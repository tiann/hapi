import { describe, expect, it, mock } from 'bun:test'
import { RpcRegistry } from '../socket/rpcRegistry'
import { Store } from '../store'
import { SyncEngine, type SyncEvent } from './syncEngine'

function createEngine(onCliEmit?: (payload: unknown) => void) {
    const store = new Store(':memory:')
    const engine = new SyncEngine(store, {
        // No CLI socket in any session room: a cancel finds the CLI offline and drops the row at once.
        of: () => ({ to: () => ({ emit: (_event: string, payload: unknown) => onCliEmit?.(payload) }), adapter: { rooms: { get: () => undefined } } })
    } as never, new RpcRegistry(), { broadcast() {} } as never)
    engine.getOrCreateMachine(
        'machine-1',
        { host: 'host', platform: 'linux', happyCliVersion: 'test' },
        null,
        'default'
    )
    return { store, engine }
}

function createClearSource(engine: SyncEngine, metadata: Record<string, unknown> = {}) {
    return engine.getOrCreateSession('clear-source', {
        path: '/tmp/project',
        host: 'host',
        machineId: 'machine-1',
        flavor: 'opencode',
        lifecycleState: 'archived',
        archiveReason: 'Cleared by /clear',
        preferredPermissionMode: 'yolo',
        opencodeSessionId: 'native-source-must-not-resume',
        ...metadata
    }, null, 'default', 'opencode/model', 'effort-x', 'high')
}


function currentReplacementId(engine: SyncEngine, sessionId: string): string {
    const id = engine.getSessionByNamespace(sessionId, 'default')?.metadata?.opencodeClearOperation?.replacementSessionId
    if (!id) throw new Error('clear reservation missing')
    return id
}

function setSpawn(engine: SyncEngine, spawnSession: ReturnType<typeof mock>) {
    ;(engine as unknown as { rpcGateway: { spawnSession: typeof spawnSession } }).rpcGateway.spawnSession = spawnSession
}

type CliAnswer = (err: null, responses: Array<{ removed?: boolean; consumed?: boolean }>) => void

/** The hub with one CLI socket in every session room; what it is asked goes to `onAsk`, which answers when the test says so. */
function createEngineWithCli(onAsk: (answer: CliAnswer, ask: { sid: string }) => void) {
    const store = new Store(':memory:')
    const room = {
        timeout: () => ({
            emit: (_event: string, data: { body?: { t?: string; sid?: string } }, callback: CliAnswer) => {
                if (data.body?.t === 'cancel-queued-message' && data.body.sid) onAsk(callback, { sid: data.body.sid })
            },
        }),
        emit: () => {},
    }
    const engine = new SyncEngine(store, {
        of: () => ({ to: () => room, adapter: { rooms: { get: () => new Set(['socket-1']) } } })
    } as never, new RpcRegistry(), { broadcast() {} } as never)
    engine.getOrCreateMachine(
        'machine-1',
        { host: 'host', platform: 'linux', happyCliVersion: 'test' },
        null,
        'default'
    )
    return { store, engine }
}

describe('SyncEngine.clearOpenCodeSession', () => {
    it.each(['resume', 'reopen'] as const)('allows %s after a failed native cleanup aborts clear', async (action) => {
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession(`abort-${action}`, {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            expect(engine.reserveOpenCodeClearSession(source.id, 'default')).toMatchObject({ type: 'success' })
            expect(engine.abortOpenCodeClearSession(source.id, 'default', currentReplacementId(engine, source.id))).toMatchObject({ type: 'success' })
            const abortedMetadata = engine.getSessionByNamespace(source.id, 'default')!.metadata!
            engine.handleSessionEnd({ sid: source.id, time: Date.now(), reason: 'error' })
            const ended = store.sessions.getSessionByNamespace(source.id, 'default')!
            store.sessions.updateSessionMetadata(source.id, abortedMetadata, ended.metadataVersion, 'default')
            ;(engine as unknown as { sessionCache: { refreshSession(id: string): unknown } }).sessionCache.refreshSession(source.id)
            setSpawn(engine, mock(async () => ({ type: 'success' as const, sessionId: source.id })))
            const result = action === 'resume'
                ? await engine.resumeSession(source.id, 'default')
                : await engine.reopenSession(source.id, 'default')
            expect(result).not.toMatchObject({ type: 'error', code: 'resume_unavailable' })
        } finally { engine.stop() }
    })
    it('durably reserves a replacement while the source is active and reuses it after archival', async () => {
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('active-clear-source', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const reserved = engine.reserveOpenCodeClearSession(source.id, 'default')
            expect(reserved.type).toBe('success')
            if (reserved.type !== 'success') throw new Error('reservation failed')
            expect(typeof reserved.sessionId).toBe('string')
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata?.opencodeClearOperation).toMatchObject({
                replacementSessionId: reserved.sessionId, state: 'reserved'
            })
            expect(engine.confirmOpenCodeClearCleanup(source.id, 'default', currentReplacementId(engine, source.id))).toMatchObject({ type: 'success' })
            const metadataBeforeEnd = engine.getSessionByNamespace(source.id, 'default')!.metadata!
            engine.handleSessionEnd({ sid: source.id, time: Date.now(), reason: 'cleared' })
            const storedAfterEnd = store.sessions.getSessionByNamespace(source.id, 'default')!
            store.sessions.updateSessionMetadata(source.id, { ...metadataBeforeEnd, lifecycleState: 'archived', archiveReason: 'Cleared by /clear' }, storedAfterEnd.metadataVersion, 'default')
            ;(engine as unknown as { sessionCache: { refreshSession(id: string): unknown } }).sessionCache.refreshSession(source.id)
            const spawnSession = mock(async (...args: unknown[]) => ({ type: 'success' as const, sessionId: args[12] as string }))
            setSpawn(engine, spawnSession)
            await expect(engine.clearOpenCodeSession(source.id, 'default')).resolves.toEqual({ type: 'success', sessionId: reserved.sessionId })
        } finally { engine.stop() }
    })

    it('transfers a running attached job to the clear replacement so source id PATCHes land', async () => {
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('job-clear-source', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const upserted = store.sessionJobs.upsert(source.id, 'beets', {
                label: 'beets import',
                status: 'running',
                remaining: 11
            })
            expect(upserted.outcome).toBe('upserted')
            const runId = upserted.outcome === 'upserted' ? upserted.job.runId : undefined
            expect(runId).toBeTruthy()

            const reserved = engine.reserveOpenCodeClearSession(source.id, 'default')
            expect(reserved.type).toBe('success')
            if (reserved.type !== 'success') throw new Error('reservation failed')
            expect(engine.confirmOpenCodeClearCleanup(source.id, 'default', reserved.sessionId)).toMatchObject({
                type: 'success'
            })
            const metadataBeforeEnd = engine.getSessionByNamespace(source.id, 'default')!.metadata!
            engine.handleSessionEnd({ sid: source.id, time: Date.now(), reason: 'cleared' })
            const storedAfterEnd = store.sessions.getSessionByNamespace(source.id, 'default')!
            store.sessions.updateSessionMetadata(
                source.id,
                { ...metadataBeforeEnd, lifecycleState: 'archived', archiveReason: 'Cleared by /clear' },
                storedAfterEnd.metadataVersion,
                'default'
            )
            ;(engine as unknown as { sessionCache: { refreshSession(id: string): unknown } }).sessionCache.refreshSession(source.id)

            const spawnSession = mock(async (...args: unknown[]) => ({ type: 'success' as const, sessionId: args[12] as string }))
            setSpawn(engine, spawnSession)
            await expect(engine.clearOpenCodeSession(source.id, 'default')).resolves.toEqual({
                type: 'success',
                sessionId: reserved.sessionId
            })

            expect(store.sessionJobs.getPrimaryRunning(source.id)).toBeNull()
            expect(store.sessionJobs.getPrimaryRunning(reserved.sessionId)?.key).toBe('beets')
            expect(engine.resolveAttachedJobSessionId(source.id, 'default')).toBe(reserved.sessionId)

            const ownerId = engine.resolveAttachedJobSessionId(source.id, 'default')
            const patched = store.sessionJobs.patch(ownerId, 'beets', {
                remaining: 4,
                expectedRunId: runId
            })
            expect(patched.outcome).toBe('patched')
            expect(store.sessionJobs.get(reserved.sessionId, 'beets')?.remaining).toBe(4)
        } finally { engine.stop() }
    })

    it('atomically redirects messages arriving after reservation to the replacement', async () => {
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('active-clear-source', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const reserved = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (reserved.type !== 'success') throw new Error('reservation failed')
            await engine.sendMessage(source.id, { text: 'late immediate', localId: 'late-immediate' })
            await engine.sendMessage(source.id, { text: 'late scheduled', localId: 'late-scheduled', scheduledAt: Date.now() + 60_000 })
            expect(store.messages.getAllMessages(source.id)).toEqual([])
            expect(store.messages.getAllMessages(reserved.sessionId).map((m) => m.localId)).toEqual(['late-immediate', 'late-scheduled'])
        } finally { engine.stop() }
    })

    it('does not take in a request addressed to the source once its row was cancelled in the replacement', async () => {
        // A request of the message is addressed to the source and still on its way when the clear reserves the
        // replacement, so the row it repeats is stored there. The page, moved to the replacement, cancels that
        // row; the request then lands, and would be stored in the replacement as a new row.
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('redirect-cancel-source', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const reserved = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (reserved.type !== 'success') throw new Error('reservation failed')
            await engine.sendMessage(source.id, { text: 'once more', localId: 'retry-after-cancel' })
            expect(store.messages.getAllMessages(reserved.sessionId).map((message) => message.localId)).toEqual(['retry-after-cancel'])
            expect(await engine.cancelQueuedMessage(reserved.sessionId, 'retry-after-cancel')).toMatchObject({ status: 'cancelled' })
            // The request of it, addressed to the source, lands now: not taken in.
            await engine.sendMessage(source.id, { text: 'once more', localId: 'retry-after-cancel' })
            expect(store.messages.getAllMessages(reserved.sessionId)).toEqual([])
            expect(store.messages.getAllMessages(source.id)).toEqual([])
        } finally { engine.stop() }
    })

    it('and a cancel addressed to the source reaches the row the clear moved to the replacement', async () => {
        // The page of the old session knows the message by its id only, and asks there.
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('redirect-cancel-from-source', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const reserved = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (reserved.type !== 'success') throw new Error('reservation failed')
            await engine.sendMessage(source.id, { text: 'moved along', localId: 'cancel-from-source' })
            expect(store.messages.getAllMessages(reserved.sessionId).map((message) => message.localId)).toEqual(['cancel-from-source'])
            expect(await engine.cancelQueuedMessage(source.id, 'cancel-from-source')).toMatchObject({ status: 'cancelled' })
            expect(store.messages.getAllMessages(reserved.sessionId)).toEqual([])
        } finally { engine.stop() }
    })

    it('and a cancel recorded in the replacement still counts for the source once the clear is aborted', async () => {
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('redirect-cancel-aborted', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const reserved = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (reserved.type !== 'success') throw new Error('reservation failed')
            await engine.sendMessage(source.id, { text: 'once more', localId: 'retry-after-abort' })
            expect(await engine.cancelQueuedMessage(reserved.sessionId, 'retry-after-abort')).toMatchObject({ status: 'cancelled' })
            // The clear is aborted: the source is its own session again.
            expect(engine.abortOpenCodeClearSession(source.id, 'default', reserved.sessionId)).toMatchObject({ type: 'success' })
            await engine.sendMessage(source.id, { text: 'once more', localId: 'retry-after-abort' })
            expect(store.messages.getAllMessages(source.id)).toEqual([])
            expect(store.messages.getAllMessages(reserved.sessionId)).toEqual([])
        } finally { engine.stop() }
    })

    it('and a cancel that found the row in the source, and is waiting for the CLI, still cancels it where the clear moved it meanwhile', async () => {
        // The cancel finds the row in the old session and asks the CLI whether it still holds the item.
        // While it waits, the clear completes and moves the row on to the replacement. The CLI then says
        // it removed the item: the guarded delete finds nothing where the row was, and the cancel would be
        // answered as done while the replacement still held the prompt.
        // What the hub asked the CLI, once it has: held in an object, as it is set from a callback. The
        // second ask, should the hub come to one, is about the replacement: answered at once.
        const cli: { asked: CliAnswer | null; asks: number } = { asked: null, asks: 0 }
        const { store, engine } = createEngineWithCli((answer) => { cli.asks += 1; if (cli.asks === 1) cli.asked = answer; else answer(null, [{ removed: true }]) })
        try {
            const source = engine.getOrCreateSession('redirect-cancel-mid-flight', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            await engine.sendMessage(source.id, { text: 'moved while asked about', localId: 'cancel-mid-flight' })
            expect(store.messages.getAllMessages(source.id).map((message) => message.localId)).toEqual(['cancel-mid-flight'])
            const reserved = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (reserved.type !== 'success') throw new Error('reservation failed')
            const cancelling = engine.cancelQueuedMessage(source.id, 'cancel-mid-flight')
            // The hub is asking the CLI.
            for (let waited = 0; cli.asked === null && waited < 50; waited++) await new Promise((resolve) => setTimeout(resolve, 10))
            if (!cli.asked) throw new Error('the hub never asked the CLI')
            // The clear completes meanwhile: what the old session holds and the agent has not taken goes on.
            store.messages.moveUninvokedMessages(source.id, reserved.sessionId)
            expect(store.messages.getAllMessages(reserved.sessionId).map((message) => message.localId)).toEqual(['cancel-mid-flight'])
            cli.asked(null, [{ removed: true }])
            expect(await cancelling).toMatchObject({ status: 'cancelled' })
            expect(store.messages.getAllMessages(source.id)).toEqual([])
            expect(store.messages.getAllMessages(reserved.sessionId)).toEqual([])
        } finally { engine.stop() }
    })

    it('and asks the replacement\'s CLI too: a prompt the clear had already handed to the replacement is not declared cancelled on the old session\'s word alone', async () => {
        // The old session's CLI says it removed the item from its queue; by then the clear has moved the
        // prompt on, and the replacement's CLI has taken it into its own. Deleted on the first word alone,
        // the row would go while the prompt could still run there.
        const askedIn: string[] = []
        // The first ask, once made: held in an object, as it is set from a callback.
        const first: { answer: CliAnswer | null } = { answer: null }
        const { store, engine } = createEngineWithCli((answer, ask) => {
            askedIn.push(ask.sid)
            if (askedIn.length === 1) {
                first.answer = answer
                return
            }
            // The replacement's CLI: the agent took the prompt there.
            answer(null, [{ consumed: true }])
        })
        try {
            const source = engine.getOrCreateSession('redirect-cancel-mid-flight-cli', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            await engine.sendMessage(source.id, { text: 'moved while asked about', localId: 'cancel-mid-flight-cli' })
            const reserved = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (reserved.type !== 'success') throw new Error('reservation failed')
            const cancelling = engine.cancelQueuedMessage(source.id, 'cancel-mid-flight-cli')
            for (let waited = 0; first.answer === null && waited < 50; waited++) await new Promise((resolve) => setTimeout(resolve, 10))
            if (!first.answer) throw new Error('the hub never asked the CLI')
            store.messages.moveUninvokedMessages(source.id, reserved.sessionId)
            first.answer(null, [{ removed: true }])
            // Both CLIs were asked, and the last word is the replacement's: the prompt was taken there.
            expect(await cancelling).toMatchObject({ status: 'invoked' })
            expect(askedIn).toEqual([source.id, reserved.sessionId])
            expect(store.messages.lookupQueuedMessage(reserved.sessionId, 'cancel-mid-flight-cli').status).toBe('invoked')
        } finally { engine.stop() }
    })

    it('and when the CLI cannot say meanwhile, the row is held where the clear moved it, for the user to resolve', async () => {
        // What the hub asked the CLI, once it has: held in an object, as it is set from a callback. The
        // second ask, should the hub come to one, is about the replacement: answered at once.
        const cli: { asked: CliAnswer | null; asks: number } = { asked: null, asks: 0 }
        const { store, engine } = createEngineWithCli((answer) => { cli.asks += 1; if (cli.asks === 1) cli.asked = answer; else answer(null, [{ removed: true }]) })
        try {
            const source = engine.getOrCreateSession('redirect-cancel-mid-flight-unknown', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            await engine.sendMessage(source.id, { text: 'moved while asked about', localId: 'cancel-mid-flight-unknown' })
            const reserved = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (reserved.type !== 'success') throw new Error('reservation failed')
            const cancelling = engine.cancelQueuedMessage(source.id, 'cancel-mid-flight-unknown')
            for (let waited = 0; cli.asked === null && waited < 50; waited++) await new Promise((resolve) => setTimeout(resolve, 10))
            if (!cli.asked) throw new Error('the hub never asked the CLI')
            store.messages.moveUninvokedMessages(source.id, reserved.sessionId)
            // The CLI has no answer that proves anything.
            cli.asked(null, [{ removed: false }])
            expect(await cancelling).toMatchObject({ status: 'busy' })
            // Not said cancelled — the prompt is still with the replacement — and not left waiting its turn there either.
            expect(store.messages.lookupQueuedMessage(reserved.sessionId, 'cancel-mid-flight-unknown').status).toBe('indeterminate')
            expect(store.messages.getAllMessages(source.id)).toEqual([])
        } finally { engine.stop() }
    })

    it('reports, asked about the source, what became of a row the clear moved to the replacement', async () => {
        // The page of the old session asks there. Were the row invisible to it, a prompt the agent had taken
        // in the replacement would be reported as nothing to cancel.
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('redirect-question-source', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const reserved = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (reserved.type !== 'success') throw new Error('reservation failed')
            await engine.sendMessage(source.id, { text: 'moved along', localId: 'asked-from-source' })
            expect(engine.getQueuedState(source.id, ['asked-from-source'])).toMatchObject({ queuedLocalIds: ['asked-from-source'], invokedLocalMessages: [] })
            store.messages.markMessagesInvoked(reserved.sessionId, ['asked-from-source'], 2_000)
            expect(engine.getQueuedState(source.id, ['asked-from-source'])).toMatchObject({ queuedLocalIds: [], invokedLocalMessages: [{ localId: 'asked-from-source', invokedAt: 2_000 }] })
        } finally { engine.stop() }
    })

    it('and a cancel recorded in a replacement that an aborted clear left still counts after a second clear', async () => {
        // The abort gives the messages back to the source; a second clear then reserves another replacement,
        // which the source's metadata names instead of the first. What was cancelled in the first is carried
        // back to the source with the messages, so that it counts wherever they go next.
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('redirect-cancel-twice', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const first = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (first.type !== 'success') throw new Error('reservation failed')
            await engine.sendMessage(source.id, { text: 'once more', localId: 'retry-after-two-clears' })
            expect(await engine.cancelQueuedMessage(first.sessionId, 'retry-after-two-clears')).toMatchObject({ status: 'cancelled' })
            expect(engine.abortOpenCodeClearSession(source.id, 'default', first.sessionId)).toMatchObject({ type: 'success' })
            const second = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (second.type !== 'success') throw new Error('reservation failed')
            await engine.sendMessage(source.id, { text: 'once more', localId: 'retry-after-two-clears' })
            expect(store.messages.getAllMessages(second.sessionId)).toEqual([])
            expect(store.messages.getAllMessages(source.id)).toEqual([])
        } finally { engine.stop() }
    })

    it('preserves FIFO from a source prompt before reservation to a redirected target prompt', async () => {
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('reservation-boundary-fifo', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            store.messages.addMessage(source.id, { text: 'A before reservation' }, 'fifo-a')
            const reserved = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (reserved.type !== 'success') throw new Error('reservation failed')
            await engine.sendMessage(source.id, { text: 'B after reservation', localId: 'fifo-b' })
            expect(engine.confirmOpenCodeClearCleanup(source.id, 'default', reserved.sessionId)).toMatchObject({ type: 'success' })
            engine.handleSessionEnd({ sid: source.id, time: Date.now(), reason: 'cleared' })
            setSpawn(engine, mock(async (...args: unknown[]) => ({ type: 'success' as const, sessionId: args[12] as string })))

            await (engine as unknown as { reconcileOpenCodeClears(): Promise<void> }).reconcileOpenCodeClears()

            expect(store.messages.getAllMessages(reserved.sessionId).map((message) => message.localId)).toEqual(['fifo-a', 'fifo-b'])
            expect(store.messages.getAllMessages(source.id)).toEqual([])
        } finally { engine.stop() }
    })

    it('gates replacement delivery during spawn and releases finalized FIFO after linking', async () => {
        const emitted: Array<{ body?: { message?: { localId?: string | null } } }> = []
        const { store, engine } = createEngine((payload) => emitted.push(payload as typeof emitted[number]))
        try {
            const source = engine.getOrCreateSession('spawn-delivery-gate', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            emitted.length = 0
            store.messages.addMessage(source.id, { text: 'A before reservation' }, 'gated-a')
            const reserved = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (reserved.type !== 'success') throw new Error('reservation failed')
            await engine.sendMessage(source.id, { text: 'B after reservation', localId: 'gated-b' })
            store.messages.addMessage(reserved.sessionId, { text: 'mature but gated' }, 'gated-scheduled', Date.now() - 1)
            expect(engine.confirmOpenCodeClearCleanup(source.id, 'default', reserved.sessionId)).toMatchObject({ type: 'success' })
            engine.handleSessionEnd({ sid: source.id, time: Date.now(), reason: 'cleared' })
            let releaseSpawn!: () => void
            let spawnStarted = false
            const spawnWait = new Promise<void>((resolve) => { releaseSpawn = resolve })
            setSpawn(engine, mock(async (...args: unknown[]) => {
                spawnStarted = true
                await spawnWait
                return { type: 'success' as const, sessionId: args[12] as string }
            }))

            const reconcile = (engine as unknown as { reconcileOpenCodeClears(): Promise<void> }).reconcileOpenCodeClears()
            while (!spawnStarted) await Promise.resolve()
            expect(store.isOpenCodeClearDeliveryGated(reserved.sessionId)).toBe(true)
            engine.handleSessionAlive({ sid: reserved.sessionId, time: Date.now() })
            engine.handleSessionAlive({ sid: reserved.sessionId, time: Date.now() + 1 })
            ;(engine as unknown as { messageService: { releaseMatureScheduledMessages(now: number): void } })
                .messageService.releaseMatureScheduledMessages(Date.now())
            expect(emitted.filter((update) => update.body?.message)).toEqual([])

            releaseSpawn()
            await reconcile
            expect(store.isOpenCodeClearDeliveryGated(reserved.sessionId)).toBe(false)
            expect(emitted.filter((update) => update.body?.message).map((update) => update.body?.message?.localId)).toEqual([
                'gated-a', 'gated-b', 'gated-scheduled'
            ])
        } finally { engine.stop() }
    })

    it.each([
        ['supersededBySessionId', 'foreign'],
        ['opencodeClearOperation', 'foreign'],
        ['supersededBySessionId', 'missing'],
        ['opencodeClearOperation', 'missing']
    ] as const)('fails closed for a forged %s redirect to a %s target', async (field, targetKind) => {
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession(`forged-${field}-${targetKind}`, {
                path: '/tmp/project', host: 'host', flavor: 'opencode'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const targetId = `target-${field}-${targetKind}`
            if (targetKind === 'foreign') {
                engine.getOrCreateSession(`foreign-${field}`, { path: '/tmp/foreign', host: 'host' }, null, 'other', undefined, undefined, undefined, targetId)
            }
            const stored = store.sessions.getSessionByNamespace(source.id, 'default')!
            const redirect = field === 'supersededBySessionId'
                ? { supersededBySessionId: targetId }
                : { opencodeClearOperation: { replacementSessionId: targetId, state: 'reserved', updatedAt: Date.now() } }
            store.sessions.updateSessionMetadata(source.id, {
                ...(stored.metadata as Record<string, unknown>), ...redirect
            }, stored.metadataVersion, 'default')
            const events: SyncEvent[] = []
            engine.subscribe((event) => events.push(event))

            await expect(engine.sendMessage(source.id, { text: 'must not cross namespace', localId: 'forged-local' })).rejects.toThrow(
                'redirect target is unavailable'
            )

            expect(store.messages.getAllMessages(source.id)).toEqual([])
            if (targetKind === 'foreign') expect(store.messages.getAllMessages(targetId)).toEqual([])
            expect(events).not.toContainEqual(expect.objectContaining({ type: 'message-received' }))
            if (targetKind === 'foreign') {
                // Nor do a cancel and a question addressed to the source reach the foreign target, where a
                // message of the same local id waits.
                store.messages.addMessage(targetId, { text: 'another tenant’s prompt' }, 'forged-local')
                expect(await engine.cancelQueuedMessage(source.id, 'forged-local')).toMatchObject({ status: 'cancelled' })
                expect(store.messages.getAllMessages(targetId).map((message) => message.localId)).toEqual(['forged-local'])
                expect(engine.getQueuedState(source.id, ['forged-local'])).toMatchObject({ queuedLocalIds: [], invokedLocalMessages: [] })
                // And a cancel recorded for the foreign session is not this session's.
                await engine.cancelQueuedMessage(targetId, 'forged-none')
                expect(engine.getQueuedState(source.id, ['forged-none']).cancelledBeforeArrivalLocalIds).toBeUndefined()
                expect(engine.getQueuedState(targetId, ['forged-none']).cancelledBeforeArrivalLocalIds).toEqual(['forged-none'])
            }
        } finally { engine.stop() }
    })

    it.each(['supersededBySessionId', 'opencodeClearOperation'] as const)(
        'allows a same-namespace %s redirect',
        async (field) => {
            const { store, engine } = createEngine()
            try {
                const source = engine.getOrCreateSession(`same-namespace-${field}`, { path: '/tmp/project', host: 'host' }, null, 'default')
                const target = engine.getOrCreateSession(`same-target-${field}`, { path: '/tmp/project', host: 'host' }, null, 'default')
                const stored = store.sessions.getSessionByNamespace(source.id, 'default')!
                const redirect = field === 'supersededBySessionId'
                    ? { supersededBySessionId: target.id }
                    : { opencodeClearOperation: { replacementSessionId: target.id, state: 'reserved', updatedAt: Date.now() } }
                store.sessions.updateSessionMetadata(source.id, {
                    ...(stored.metadata as Record<string, unknown>), ...redirect
                }, stored.metadataVersion, 'default')
                await engine.sendMessage(source.id, { text: 'same namespace', localId: `same-${field}` })
                expect(store.messages.getAllMessages(source.id)).toEqual([])
                expect(store.messages.getAllMessages(target.id)).toEqual([
                    expect.objectContaining({ localId: `same-${field}`, invokedAt: null })
                ])
            } finally { engine.stop() }
        }
    )

    it('refuses to abort a clear whose replacement is in another namespace, moving nothing', async () => {
        // The metadata names the replacement, and a session's metadata is its own to write. An abort gives
        // the replacement's uninvoked messages back to the source — and, since the cancels are carried back
        // with them, its cancels. With a replacement of another namespace named, none of that is this
        // session's to have.
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('forged-abort-source', { path: '/tmp/project', host: 'host', flavor: 'opencode' }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const foreignId = 'forged-abort-foreign'
            engine.getOrCreateSession('forged-abort-foreign-session', { path: '/tmp/foreign', host: 'host' }, null, 'other', undefined, undefined, undefined, foreignId)
            store.messages.addMessage(foreignId, { text: 'another tenant’s prompt' }, 'their-local')
            await engine.cancelQueuedMessage(foreignId, 'their-cancel')
            const stored = store.sessions.getSessionByNamespace(source.id, 'default')!
            store.sessions.updateSessionMetadata(source.id, {
                ...(stored.metadata as Record<string, unknown>),
                opencodeClearOperation: { replacementSessionId: foreignId, state: 'reserved', updatedAt: Date.now() }
            }, stored.metadataVersion, 'default')
            ;(engine as unknown as { sessionCache: { refreshSession(id: string): unknown } }).sessionCache.refreshSession(source.id)

            expect(engine.abortOpenCodeClearSession(source.id, 'default', foreignId)).toMatchObject({ type: 'error' })
            // The reservation stands as it was; nothing came from the other namespace.
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata?.opencodeClearOperation?.state).toBe('reserved')
            expect(store.messages.getAllMessages(foreignId).map((message) => message.localId)).toEqual(['their-local'])
            expect(store.messages.getAllMessages(source.id)).toEqual([])
            expect(engine.getQueuedState(source.id, ['their-cancel']).cancelledBeforeArrivalLocalIds).toBeUndefined()
        } finally { engine.stop() }
    })

    it('recovers cleanup-confirmed clear when the CLI dies before writing archive metadata', async () => {
        const { engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('crashed-clear-source', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const reserved = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (reserved.type !== 'success') throw new Error('reservation failed')
            expect(engine.confirmOpenCodeClearCleanup(source.id, 'default', currentReplacementId(engine, source.id))).toMatchObject({ type: 'success' })
            engine.handleSessionEnd({ sid: source.id, time: Date.now(), reason: 'error' })
            const spawnSession = mock(async (...args: unknown[]) => ({ type: 'success' as const, sessionId: args[12] as string }))
            setSpawn(engine, spawnSession)
            await (engine as unknown as { reconcileOpenCodeClears(): Promise<void> }).reconcileOpenCodeClears()
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata).toMatchObject({
                lifecycleState: 'archived', archiveReason: 'Cleared by /clear', supersededBySessionId: reserved.sessionId
            })
            expect(spawnSession).toHaveBeenCalledTimes(1)
        } finally { engine.stop() }
    })

    it('recovers a persisted pending spawn with the exact replacement identity after restart', async () => {
        const { engine } = createEngine()
        try {
            const replacementSessionId = 'pending-before-spawn'
            const source = createClearSource(engine, {
                opencodeClearOperation: {
                    replacementSessionId,
                    state: 'pending',
                    updatedAt: Date.now()
                }
            })
            const spawnSession = mock(async (...args: unknown[]) => ({
                type: 'success' as const,
                sessionId: args[12] as string
            }))
            setSpawn(engine, spawnSession)

            await (engine as unknown as { reconcileOpenCodeClears(): Promise<void> }).reconcileOpenCodeClears()

            expect(spawnSession).toHaveBeenCalledTimes(1)
            expect(spawnSession.mock.calls[0]?.[12]).toBe(replacementSessionId)
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata).toMatchObject({
                supersededBySessionId: replacementSessionId,
                opencodeClearOperation: { replacementSessionId, state: 'completed' }
            })
        } finally { engine.stop() }
    })

    it('safely aborts an inactive unconfirmed reservation and restores held messages', async () => {
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('unconfirmed-clear-source', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            expect(engine.reserveOpenCodeClearSession(source.id, 'default')).toMatchObject({ type: 'success' })
            await engine.sendMessage(source.id, { text: 'held during lost response', localId: 'lost-response-held' })
            engine.handleSessionEnd({ sid: source.id, time: Date.now(), reason: 'error' })
            const spawnSession = mock(async () => ({ type: 'success' as const, sessionId: 'must-not-spawn' }))
            setSpawn(engine, spawnSession)
            await (engine as unknown as { reconcileOpenCodeClears(): Promise<void> }).reconcileOpenCodeClears()
            expect(spawnSession).not.toHaveBeenCalled()
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata?.opencodeClearOperation?.state).toBe('aborted')
            expect(store.messages.getAllMessages(source.id)).toEqual([
                expect.objectContaining({ localId: 'lost-response-held', invokedAt: null })
            ])
            expect((engine as unknown as { isOpenCodeClearSource(session: unknown): boolean }).isOpenCodeClearSource(
                engine.getSessionByNamespace(source.id, 'default')!
            )).toBe(false)
        } finally { engine.stop() }
    })

    it('does not treat heartbeat expiry as process-death proof for a live reservation', async () => {
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('heartbeat-expired-reservation', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() - 120_000 })
            expect(engine.reserveOpenCodeClearSession(source.id, 'default')).toMatchObject({ type: 'success' })
            await engine.sendMessage(source.id, { text: 'still owned', localId: 'still-owned' })
            const cached = engine.getSessionByNamespace(source.id, 'default') as unknown as { activeAt: number }
            cached.activeAt = Date.now() - 120_000
            const spawnSession = mock(async () => ({ type: 'success' as const, sessionId: 'must-not-spawn' }))
            setSpawn(engine, spawnSession)
            ;(engine as unknown as { expireInactive(): void }).expireInactive()
            await (engine as unknown as { reconcileOpenCodeClears(): Promise<void> }).reconcileOpenCodeClears()
            expect(engine.getSessionByNamespace(source.id, 'default')?.active).toBe(false)
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata?.opencodeClearOperation?.state).toBe('reserved')
            expect(store.messages.getAllMessages(source.id)).toEqual([])
            expect(spawnSession).not.toHaveBeenCalled()
            const gateway = (engine as unknown as { rpcGateway: { stopRunnerSession: ReturnType<typeof mock> } }).rpcGateway
            gateway.stopRunnerSession = mock(async () => 'still_alive' as const)
            await expect(engine.resumeSession(source.id, 'default')).resolves.toMatchObject({ type: 'error', code: 'resume_unavailable' })
            gateway.stopRunnerSession = mock(async () => 'already_gone' as const)
            expect(await (engine as unknown as { recoverInactiveReservedClear(session: unknown, namespace: string): Promise<boolean> })
                .recoverInactiveReservedClear(engine.getSessionByNamespace(source.id, 'default')!, 'default')).toBe(true)
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata?.opencodeClearOperation?.state).toBe('aborted')
            expect((engine as unknown as { isOpenCodeClearSource(session: unknown): boolean }).isOpenCodeClearSource(
                engine.getSessionByNamespace(source.id, 'default')!
            )).toBe(false)
            expect(store.messages.getAllMessages(source.id)).toEqual([
                expect.objectContaining({ localId: 'still-owned', invokedAt: null })
            ])
        } finally { engine.stop() }
    })

    it.each(['confirm', 'reactivate'] as const)('does not abort when %s wins during StopSession await', async (winner) => {
        const { engine } = createEngine()
        try {
            const source = engine.getOrCreateSession(`stop-race-${winner}`, {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const reserved = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (reserved.type !== 'success') throw new Error('reservation failed')
            const cached = engine.getSessionByNamespace(source.id, 'default') as unknown as { activeAt: number }
            cached.activeAt = Date.now() - 120_000
            ;(engine as unknown as { expireInactive(): void }).expireInactive()
            let release!: () => void
            const stop = new Promise<void>((resolve) => { release = resolve })
            ;(engine as unknown as { rpcGateway: { stopRunnerSession: unknown } }).rpcGateway.stopRunnerSession = mock(async () => {
                await stop
                return 'already_gone' as const
            })
            const recovery = (engine as unknown as { recoverInactiveReservedClear(session: unknown, namespace: string): Promise<boolean> })
                .recoverInactiveReservedClear(engine.getSessionByNamespace(source.id, 'default')!, 'default')
            await Promise.resolve()
            if (winner === 'confirm') {
                expect(engine.confirmOpenCodeClearCleanup(source.id, 'default', currentReplacementId(engine, source.id))).toMatchObject({ type: 'success' })
            } else {
                engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            }
            release()
            expect(await recovery).toBe(false)
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata?.opencodeClearOperation?.state)
                .toBe(winner === 'confirm' ? 'cleanup-confirmed' : 'reserved')
        } finally { engine.stop() }
    })

    it('rejects a delayed cleanup confirmation after explicit exit owns the abort', () => {
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('confirm-after-exit', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            expect(engine.reserveOpenCodeClearSession(source.id, 'default')).toMatchObject({ type: 'success' })
            const original = store.abortOpenCodeClearOperation.bind(store)
            store.abortOpenCodeClearOperation = (() => ({ result: 'error' as const })) as typeof original
            engine.handleSessionEnd({ sid: source.id, time: Date.now(), reason: 'error' })
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata?.opencodeClearOperation?.state).toBe('abort-needed')
            expect(engine.confirmOpenCodeClearCleanup(source.id, 'default', currentReplacementId(engine, source.id))).toMatchObject({ type: 'error' })
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata?.opencodeClearOperation?.state).toBe('abort-needed')
        } finally { engine.stop() }
    })

    it('rejects a delayed cleanup-failure abort after cleanup confirmation', () => {
        const { engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('abort-after-confirm', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            expect(engine.reserveOpenCodeClearSession(source.id, 'default')).toMatchObject({ type: 'success' })
            expect(engine.confirmOpenCodeClearCleanup(source.id, 'default', currentReplacementId(engine, source.id))).toMatchObject({ type: 'success' })
            expect(engine.abortOpenCodeClearSession(source.id, 'default', currentReplacementId(engine, source.id))).toMatchObject({ type: 'error' })
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata?.opencodeClearOperation?.state).toBe('cleanup-confirmed')
        } finally { engine.stop() }
    })

    it('does not confirm a stale reservation identity', () => {
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('stale-confirm-identity', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            expect(engine.reserveOpenCodeClearSession(source.id, 'default')).toMatchObject({ type: 'success' })
            const stored = store.sessions.getSessionByNamespace(source.id, 'default')!
            store.sessions.updateSessionMetadata(source.id, {
                ...(stored.metadata as Record<string, unknown>),
                opencodeClearOperation: { replacementSessionId: 'new-owner', state: 'reserved', updatedAt: Date.now() }
            }, stored.metadataVersion, 'default')
            expect(engine.confirmOpenCodeClearCleanup(source.id, 'default', currentReplacementId(engine, source.id))).toMatchObject({ type: 'error' })
            const persisted = store.sessions.getSessionByNamespace(source.id, 'default')?.metadata as Record<string, unknown>
            expect(persisted.opencodeClearOperation).toMatchObject({
                replacementSessionId: 'new-owner', state: 'reserved'
            })
        } finally { engine.stop() }
    })

    it('treats a lost cleanup-confirm success response as an idempotent retry', () => {
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('lost-confirm-response', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const reserved = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (reserved.type !== 'success') throw new Error('reservation failed')
            const original = store.transitionOpenCodeClearOperation.bind(store)
            let loseResponse = true
            store.transitionOpenCodeClearOperation = ((...args: Parameters<typeof original>) => {
                const result = original(...args)
                if (loseResponse && result.result === 'success') {
                    loseResponse = false
                    return { result: 'version-mismatch' as const }
                }
                return result
            }) as typeof store.transitionOpenCodeClearOperation
            expect(engine.confirmOpenCodeClearCleanup(source.id, 'default', currentReplacementId(engine, source.id))).toEqual({
                type: 'success', sessionId: reserved.sessionId
            })
            expect(engine.confirmOpenCodeClearCleanup(source.id, 'default', currentReplacementId(engine, source.id))).toEqual({
                type: 'success', sessionId: reserved.sessionId
            })
        } finally { engine.stop() }
    })

    it('treats a lost abort success response as an idempotent retry', async () => {
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('lost-abort-response', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            expect(engine.reserveOpenCodeClearSession(source.id, 'default')).toMatchObject({ type: 'success' })
            await engine.sendMessage(source.id, { text: 'restore once', localId: 'restore-once' })
            const original = store.abortOpenCodeClearOperation.bind(store)
            let loseResponse = true
            store.abortOpenCodeClearOperation = ((...args: Parameters<typeof original>) => {
                const result = original(...args)
                if (loseResponse && result.result === 'success') {
                    loseResponse = false
                    return { result: 'version-mismatch' as const }
                }
                return result
            }) as typeof store.abortOpenCodeClearOperation
            const replacementId = currentReplacementId(engine, source.id)
            expect(engine.getSessionByNamespace(replacementId, 'default')?.hasConversationContent).toBe(true)
            expect(engine.abortOpenCodeClearSession(source.id, 'default', replacementId)).toEqual({ type: 'success', sessionId: source.id })
            expect(engine.getSessionByNamespace(source.id, 'default')?.hasConversationContent).toBe(true)
            expect(engine.getSessionByNamespace(replacementId, 'default')?.hasConversationContent).toBe(false)
            expect(engine.abortOpenCodeClearSession(source.id, 'default', replacementId)).toEqual({ type: 'success', sessionId: source.id })
            expect(engine.getSessionByNamespace(replacementId, 'default')?.hasConversationContent).toBe(false)
            expect(store.messages.getAllMessages(source.id)).toEqual([
                expect.objectContaining({ localId: 'restore-once', invokedAt: null })
            ])
        } finally { engine.stop() }
    })

    it.each(['confirm', 'abort'] as const)('does not let delayed reservation A %s mutate reservation B', (callback) => {
        const { engine } = createEngine()
        try {
            const source = engine.getOrCreateSession(`stale-a-${callback}`, {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const first = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (first.type !== 'success') throw new Error('first reservation failed')
            expect(engine.abortOpenCodeClearSession(source.id, 'default', first.sessionId)).toMatchObject({ type: 'success' })
            const second = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (second.type !== 'success') throw new Error('second reservation failed')
            const result = callback === 'confirm'
                ? engine.confirmOpenCodeClearCleanup(source.id, 'default', first.sessionId)
                : engine.abortOpenCodeClearSession(source.id, 'default', first.sessionId)
            expect(result).toMatchObject({ type: 'error' })
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata?.opencodeClearOperation).toMatchObject({
                replacementSessionId: second.sessionId,
                state: 'reserved'
            })
        } finally { engine.stop() }
    })

    it('aborts a reservation after native cleanup failure and restores held rows to the source', async () => {
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('abort-clear-source', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const reserved = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (reserved.type !== 'success') throw new Error('reservation failed')
            await engine.sendMessage(source.id, { text: 'held', localId: 'held' })
            expect(store.messages.getAllMessages(reserved.sessionId)).toHaveLength(1)
            expect(store.isOpenCodeClearDeliveryGated(reserved.sessionId)).toBe(true)
            expect(engine.getSessionByNamespace(source.id, 'default')?.hasConversationContent).toBe(false)
            expect(engine.getSessionByNamespace(reserved.sessionId, 'default')?.hasConversationContent).toBe(true)
            expect(engine.abortOpenCodeClearSession(source.id, 'default', currentReplacementId(engine, source.id))).toEqual({ type: 'success', sessionId: source.id })
            expect(store.isOpenCodeClearDeliveryGated(reserved.sessionId)).toBe(false)
            expect(engine.getSessionByNamespace(source.id, 'default')?.hasConversationContent).toBe(true)
            expect(engine.getSessionByNamespace(reserved.sessionId, 'default')?.hasConversationContent).toBe(false)
            expect(store.messages.getAllMessages(source.id).map((m) => m.localId)).toEqual(['held'])
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata?.opencodeClearOperation?.state).toBe('aborted')
            engine.handleSessionEnd({ sid: source.id, time: Date.now(), reason: 'error' })
            expect((engine as unknown as { isOpenCodeClearSource(session: unknown): boolean }).isOpenCodeClearSource(
                engine.getSessionByNamespace(source.id, 'default')!
            )).toBe(false)
        } finally { engine.stop() }
    })

    it('durably retries an explicit-exit abort after a metadata write failure', async () => {
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('abort-retry-source', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner',
                lifecycleState: 'archived', archiveReason: 'Archived before clear abort'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            expect(engine.reserveOpenCodeClearSession(source.id, 'default')).toMatchObject({ type: 'success' })
            await engine.sendMessage(source.id, { text: 'restore atomically', localId: 'atomic-held' })
            const original = store.abortOpenCodeClearOperation.bind(store)
            let fail = true
            store.abortOpenCodeClearOperation = ((...args: Parameters<typeof original>) => {
                if (fail) return { result: 'not-found' as const }
                return original(...args)
            }) as typeof store.abortOpenCodeClearOperation
            engine.handleSessionEnd({ sid: source.id, time: Date.now(), reason: 'error' })
            expect(store.messages.getAllMessages(source.id)).toEqual([])
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata?.opencodeClearOperation?.state).toBe('abort-needed')
            fail = false
            await (engine as unknown as { reconcileOpenCodeClears(): Promise<void> }).reconcileOpenCodeClears()
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata?.opencodeClearOperation?.state).toBe('aborted')
            expect(store.messages.getAllMessages(source.id)).toEqual([
                expect.objectContaining({ localId: 'atomic-held', invokedAt: null })
            ])
        } finally { engine.stop() }
    })

    it('re-reserves an aborted operation with a fresh durable identity', () => {
        const { engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('retry-clear-source', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const first = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (first.type !== 'success') throw new Error('reservation failed')
            expect(engine.abortOpenCodeClearSession(source.id, 'default', currentReplacementId(engine, source.id))).toMatchObject({ type: 'success' })
            const second = engine.reserveOpenCodeClearSession(source.id, 'default')
            expect(second).toMatchObject({ type: 'success', sessionId: expect.any(String) })
            if (second.type !== 'success') throw new Error('re-reservation failed')
            expect(second.sessionId).not.toBe(first.sessionId)
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata?.opencodeClearOperation).toMatchObject({
                replacementSessionId: second.sessionId, state: 'reserved'
            })
        } finally { engine.stop() }
    })
    it.each(['resume', 'reopen'] as const)('blocks %s of an archived clear source before spawning', async (action) => {
        const { engine } = createEngine()
        try {
            const source = createClearSource(engine)
            const spawnSession = mock(async () => ({ type: 'success' as const, sessionId: 'must-not-spawn' }))
            setSpawn(engine, spawnSession)

            const result = action === 'resume'
                ? await engine.resumeSession(source.id, 'default')
                : await engine.reopenSession(source.id, 'default')

            expect(result).toMatchObject({ type: 'error', code: 'resume_unavailable' })
            expect(spawnSession).not.toHaveBeenCalled()
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata).toMatchObject({
                lifecycleState: 'archived',
                archiveReason: 'Cleared by /clear'
            })
        } finally {
            engine.stop()
        }
    })

    it('persists a preallocated replacement before spawning, preserving launch settings but never native source identity', async () => {
        const { engine } = createEngine()
        try {
            const source = createClearSource(engine)
            let operationAtSpawn: { replacementSessionId: string } | undefined
            const spawnSession = mock(async (...args: unknown[]) => {
                operationAtSpawn = engine.getSessionByNamespace(source.id, 'default')?.metadata?.opencodeClearOperation
                return {
                    type: 'success' as const,
                    sessionId: args[12] as string
                }
            })
            setSpawn(engine, spawnSession)

            await expect(engine.clearOpenCodeSession(source.id, 'default')).resolves.toMatchObject({
                type: 'success',
                sessionId: expect.any(String)
            })
            const replacementSessionId = spawnSession.mock.calls[0]?.[12] as string
            expect(replacementSessionId).toEqual(expect.any(String))
            expect(operationAtSpawn?.replacementSessionId).toBe(replacementSessionId)
            expect(replacementSessionId).not.toBe(source.id)
            expect(spawnSession).toHaveBeenCalledWith(
                'machine-1',
                '/tmp/project',
                'opencode',
                'opencode/model',
                'high',
                false,
                undefined,
                undefined,
                undefined,
                'effort-x',
                'yolo',
                undefined,
                replacementSessionId,
                undefined,
                undefined,
                // startingMode — not applicable to an OpenCode clear replacement
                undefined,
                // forkSession / reservedSessionId — clear uses reopen existingSessionId
                undefined,
                undefined,
                // resumeSessionAt — Claude-only history flag (drops guard not emitted)
                undefined
            )
            expect(engine.getSessionByNamespace(replacementSessionId, 'default')?.metadata).toMatchObject({
                flavor: 'opencode',
                path: '/tmp/project'
            })
            expect(engine.getSessionByNamespace(replacementSessionId, 'default')?.metadata?.opencodeSessionId).toBeUndefined()
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata).toMatchObject({
                supersededBySessionId: replacementSessionId
            })
        } finally {
            engine.stop()
        }
    })

    it('reserves an independent replacement row for each cleared source', async () => {
        const { engine } = createEngine()
        try {
            const first = createClearSource(engine)
            const second = engine.getOrCreateSession('another-clear-source', {
                path: '/tmp/another-project', host: 'host', machineId: 'machine-1', flavor: 'opencode',
                lifecycleState: 'archived', archiveReason: 'Cleared by /clear'
            }, null, 'default')
            const spawnSession = mock(async (...args: unknown[]) => ({ type: 'success' as const, sessionId: args[12] as string }))
            setSpawn(engine, spawnSession)

            const firstResult = await engine.clearOpenCodeSession(first.id, 'default')
            const secondResult = await engine.clearOpenCodeSession(second.id, 'default')
            expect(firstResult).toMatchObject({ type: 'success' })
            expect(secondResult).toMatchObject({ type: 'success' })
            if (firstResult.type !== 'success' || secondResult.type !== 'success') throw new Error('expected successful clears')
            expect(firstResult.sessionId).not.toBe(secondResult.sessionId)
        } finally {
            engine.stop()
        }
    })

    it('retries a failed spawn against the same durable replacement id', async () => {
        const { engine } = createEngine()
        try {
            const source = createClearSource(engine)
            const firstSpawn = mock(async () => ({ type: 'error' as const, message: 'runner unavailable' }))
            setSpawn(engine, firstSpawn)
            await expect(engine.clearOpenCodeSession(source.id, 'default')).resolves.toMatchObject({
                type: 'error', code: 'spawn_failed'
            })

            const pendingId = engine.getSessionByNamespace(source.id, 'default')?.metadata?.opencodeClearOperation?.replacementSessionId
            expect(pendingId).toEqual(expect.any(String))
            if (!pendingId) throw new Error('expected durable replacement id')
            const secondSpawn = mock(async (...args: unknown[]) => ({ type: 'success' as const, sessionId: args[12] as string }))
            setSpawn(engine, secondSpawn)
            await expect(engine.clearOpenCodeSession(source.id, 'default')).resolves.toEqual({
                type: 'success', sessionId: pendingId
            })
            expect(secondSpawn.mock.calls[0]?.[12]).toBe(pendingId)
        } finally {
            engine.stop()
        }
    })

    it('returns the durable replacement to a reconnecting clear source without spawning again', async () => {
        const { engine } = createEngine()
        try {
            const source = createClearSource(engine, { supersededBySessionId: 'already-fresh' })
            const spawnSession = mock(async () => ({ type: 'success' as const, sessionId: 'must-not-spawn' }))
            setSpawn(engine, spawnSession)

            await expect(engine.clearOpenCodeSession(source.id, 'default')).resolves.toEqual({
                type: 'success', sessionId: 'already-fresh'
            })
            expect(spawnSession).not.toHaveBeenCalled()
        } finally {
            engine.stop()
        }
    })

    it('refuses source metadata that points to a machine outside its namespace', async () => {
        const { engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('cross-namespace-clear', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode',
                lifecycleState: 'archived', archiveReason: 'Cleared by /clear'
            }, null, 'other')
            const spawnSession = mock(async () => ({ type: 'success' as const, sessionId: 'must-not-spawn' }))
            setSpawn(engine, spawnSession)

            await expect(engine.clearOpenCodeSession(source.id, 'other')).resolves.toMatchObject({
                type: 'error', code: 'clear_unavailable'
            })
            expect(spawnSession).not.toHaveBeenCalled()
        } finally {
            engine.stop()
        }
    })

    it('moves pending scheduled prompts to the replacement before it links the archived source', async () => {
        const { store, engine } = createEngine()
        try {
            const source = createClearSource(engine)
            const events: Array<{ type: string, sessionId?: string }> = []
            engine.subscribe((event) => events.push(event))
            const scheduled = store.messages.addMessage(source.id, { text: 'send later' }, 'scheduled-clear', Date.now() + 60_000)
            const spawnSession = mock(async (...args: unknown[]) => ({ type: 'success' as const, sessionId: args[12] as string }))
            setSpawn(engine, spawnSession)

            const result = await engine.clearOpenCodeSession(source.id, 'default')
            expect(result).toMatchObject({ type: 'success' })
            if (result.type !== 'success') throw new Error('expected successful clear')
            expect(store.messages.getAllMessages(source.id)).not.toEqual(expect.arrayContaining([
                expect.objectContaining({ id: scheduled.id })
            ]))
            expect(store.messages.getAllMessages(result.sessionId)).toEqual(expect.arrayContaining([
                expect.objectContaining({ id: scheduled.id, localId: 'scheduled-clear', invokedAt: null })
            ]))
            expect(events).toContainEqual(expect.objectContaining({ type: 'messages-invalidated', sessionId: source.id }))
            expect(events).toContainEqual(expect.objectContaining({ type: 'messages-invalidated', sessionId: result.sessionId }))
        } finally {
            engine.stop()
        }
    })

    it('moves every held prompt to the replacement without falsely consuming it', async () => {
        const { store, engine } = createEngine()
        try {
            const source = createClearSource(engine)
            store.messages.addMessage(source.id, { text: 'rejected immediate' }, 'immediate-after-clear')
            store.messages.addMessage(source.id, { text: 'scheduled transfer' }, 'scheduled-after-clear', Date.now() + 60_000)
            const events: Array<{ type: string, sessionId?: string, localIds?: string[] }> = []
            engine.subscribe((event) => events.push(event))
            setSpawn(engine, mock(async (...args: unknown[]) => ({ type: 'success' as const, sessionId: args[12] as string })))

            const result = await engine.clearOpenCodeSession(source.id, 'default')
            if (result.type !== 'success') throw new Error('expected successful clear')

            expect(store.messages.getAllMessages(source.id)).toEqual([])
            expect(store.messages.getAllMessages(result.sessionId)).toEqual(expect.arrayContaining([
                expect.objectContaining({ localId: 'immediate-after-clear', invokedAt: null }),
                expect.objectContaining({ localId: 'scheduled-after-clear', invokedAt: null })
            ]))
            expect(events).not.toContainEqual(expect.objectContaining({ type: 'messages-consumed' }))
        } finally {
            engine.stop()
        }
    })

    it('keeps the replacement copy when source and target share a queued localId', async () => {
        const { store, engine } = createEngine()
        try {
            const source = engine.getOrCreateSession('duplicate-held-source', {
                path: '/tmp/project', host: 'host', machineId: 'machine-1', flavor: 'opencode', startedBy: 'runner'
            }, null, 'default')
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const reserved = engine.reserveOpenCodeClearSession(source.id, 'default')
            if (reserved.type !== 'success') throw new Error('reservation failed')
            store.messages.addMessage(reserved.sessionId, { text: 'authoritative retry' }, 'duplicate-local-id')
            store.messages.addMessage(source.id, { text: 'stale source copy' }, 'duplicate-local-id')
            store.messages.addMessage(source.id, { text: 'unique immediate' }, 'unique-immediate')
            store.messages.addMessage(source.id, { text: 'unique scheduled' }, 'unique-scheduled', Date.now() + 60_000)
            expect(engine.confirmOpenCodeClearCleanup(source.id, 'default', reserved.sessionId)).toMatchObject({ type: 'success' })
            engine.handleSessionEnd({ sid: source.id, time: Date.now(), reason: 'cleared' })
            setSpawn(engine, mock(async (...args: unknown[]) => ({ type: 'success' as const, sessionId: args[12] as string })))

            await (engine as unknown as { reconcileOpenCodeClears(): Promise<void> }).reconcileOpenCodeClears()

            expect(store.messages.getAllMessages(source.id)).toEqual([])
            expect(store.messages.getAllMessages(reserved.sessionId).map((message) => ({
                localId: message.localId,
                text: (message.content as { text: string }).text,
                invokedAt: message.invokedAt
            }))).toEqual([
                { localId: 'duplicate-local-id', text: 'authoritative retry', invokedAt: null },
                { localId: 'unique-immediate', text: 'unique immediate', invokedAt: null },
                { localId: 'unique-scheduled', text: 'unique scheduled', invokedAt: null }
            ])
            expect(engine.getSessionByNamespace(source.id, 'default')?.metadata?.supersededBySessionId).toBe(reserved.sessionId)
        } finally { engine.stop() }
    })

    it('refuses before spawning while the source is still active', async () => {
        const { engine } = createEngine()
        try {
            const source = createClearSource(engine)
            engine.handleSessionAlive({ sid: source.id, time: Date.now() })
            const spawnSession = mock(async () => ({ type: 'success' as const, sessionId: 'must-not-spawn' }))
            setSpawn(engine, spawnSession)

            await expect(engine.clearOpenCodeSession(source.id, 'default')).resolves.toMatchObject({
                type: 'error', code: 'clear_unavailable'
            })
            expect(spawnSession).not.toHaveBeenCalled()
        } finally {
            engine.stop()
        }
    })
})
