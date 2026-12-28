import { afterEach, describe, expect, it, setSystemTime } from 'bun:test'
import { Store } from '../store'
import { RpcRegistry } from '../socket/rpcRegistry'
import type { SyncEvent } from '@hapi/protocol/types'
import { InputTranslationService } from './inputTranslation'
import { CONTINUE_PROMPT } from './interruptedTurns'
import { SyncEngine } from './syncEngine'

const NAMESPACE = 'default'
const MACHINE = 'machine-1'
const PID = 4242
const START_MARKER = 'Mon Jan  1 00:00:00 2024'

function collectEvents(): { events: SyncEvent[]; sink: { broadcast(event: SyncEvent): void } } {
    const events: SyncEvent[] = []
    return {
        events,
        sink: { broadcast(event: SyncEvent) { events.push(event) } }
    }
}

function createEngine(rooms?: Map<string, Set<string>>, store = new Store(':memory:'), sentPrompts: unknown[] = []): {
    store: Store
    engine: SyncEngine
    events: SyncEvent[]
} {
    const { events, sink } = collectEvents()
    const emit = (_event: string, update: { body?: { t?: string } }) => {
        if (update.body?.t === 'new-message') sentPrompts.push(update)
    }
    const io = rooms
        ? {
            of: (_name: string) => ({
                adapter: { rooms },
                to: () => ({ emit })
            })
        }
        : {}
    const engine = new SyncEngine(store, io as never, new RpcRegistry(), sink as never)
    return { store, engine, events }
}

function registerMachine(engine: SyncEngine): void {
    engine.getOrCreateMachine(
        MACHINE,
        { host: 'localhost', platform: 'linux', happyCliVersion: '0.1.0' },
        null,
        NAMESPACE
    )
    engine.handleMachineAlive({ machineId: MACHINE, time: Date.now() })
}

function createOwnedSession(
    engine: SyncEngine,
    tag: string,
    overrides: Record<string, unknown> = {}
) {
    return engine.getOrCreateSession(
        tag,
        {
            path: '/tmp/project',
            host: 'localhost',
            machineId: MACHINE,
            hostPid: PID,
            hostStartMarker: START_MARKER,
            startedBy: 'runner',
            lifecycleState: 'running',
            flavor: 'claude',
            claudeSessionId: 'claude-session-1',
            ...overrides
        },
        null,
        NAMESPACE,
        'sonnet'
    )
}

function markActive(engine: SyncEngine, sessionId: string, thinking = true): void {
    engine.handleSessionAlive({
        sid: sessionId,
        time: Date.now(),
        thinking,
        mode: 'remote'
    })
}

describe('handleSessionChildExited owner guard', () => {
    it('leaves the first prompt queued when the runner reports exit before native session creation', () => {
        const { engine, store } = createEngine(new Map())
        try {
            registerMachine(engine)
            const { id } = createOwnedSession(engine, 'offline-exit', { flavor: 'opencode' })
            markActive(engine, id)
            store.messages.addMessage(id, { role: 'user', content: { type: 'text', text: 'hello' } }, 'pending')
            expect(engine.handleSessionChildExited({
                machineId: MACHINE, namespace: NAMESPACE, sid: id, pid: PID,
                processStartMarker: START_MARKER, time: Date.now()
            })).toBe(true)
            expect(store.messages.getImmediateQueuedLocalMessages(id)).toHaveLength(1)
        } finally {
            engine.stop()
        }
    })

    it('holds remote OpenCode input across reattachment when session-end was lost', () => {
        const { engine, store } = createEngine(new Map())
        try {
            registerMachine(engine)
            const { id } = createOwnedSession(engine, 'offline-exit', { flavor: 'opencode', opencodeSessionId: 'native' })
            markActive(engine, id)
            store.messages.addMessage(id, { role: 'user', content: { type: 'text', text: 'hello' } }, 'pending')
            expect(engine.handleSessionChildExited({
                machineId: MACHINE, namespace: NAMESPACE, sid: id, pid: PID,
                processStartMarker: START_MARKER, time: Date.now()
            })).toBe(true)
            markActive(engine, id)
            expect(store.messages.lookupQueuedMessage(id, 'pending').status).toBe('indeterminate')
            expect(store.messages.getImmediateQueuedLocalMessages(id)).toHaveLength(0)
        } finally {
            engine.stop()
        }
    })

    it.each([
        { before: 'nothing', after: 'nothing', status: 'indeterminate' },
        { before: 'a disconnect', after: 'nothing', status: 'queued' },
        { before: 'a disconnect', after: 'a hub restart', status: 'queued' },
        { before: 'a disconnect', after: 'a catch-up request', status: 'indeterminate' },
        { before: 'a disconnect', after: 'a reconnect and the same request again', status: 'indeterminate' },
        { before: '10 s of silence', after: 'nothing', status: 'queued' },
        { before: '10 s of silence', after: 'a keepalive', status: 'indeterminate' },
        { before: 'the start of a clear', after: 'nothing', status: 'queued' }
    ])('finds an OpenCode prompt $status after a machine restart if $before came before it and $after after it', async ({ before, after, status }) => {
        const rooms = new Map<string, Set<string>>()
        const sentPrompts: unknown[] = []
        let { engine, store } = createEngine(rooms, undefined, sentPrompts)
        try {
            registerMachine(engine)
            const { id } = createOwnedSession(engine, 'offline-exit', { flavor: 'opencode', opencodeSessionId: 'native' })
            rooms.set(`session:${id}`, new Set(['socket']))
            markActive(engine, id)
            if (before === 'a disconnect') rooms.clear()
            if (before === '10 s of silence') setSystemTime(Date.now() + 10_000)
            if (before === 'the start of a clear') expect(engine.reserveOpenCodeClearSession(id, NAMESPACE).type).toBe('success')
            const isRepeated = after === 'a reconnect and the same request again'
            const request = { text: 'hello', localId: isRepeated ? 'prompt' : undefined }
            await engine.sendMessage(id, request)
            if (isRepeated) {
                rooms.set(`session:${id}`, new Set(['socket']))
                await engine.sendMessage(id, request)
            }
            if (after === 'a keepalive') markActive(engine, id)
            if (after === 'a catch-up request') {
                sentPrompts.push(...engine.getDeliverableMessagesAfter(id, { afterSeq: 0, limit: 10, now: Date.now() }))
            }
            if (after === 'a hub restart') {
                engine.stop()
                engine = createEngine(rooms, store, sentPrompts).engine
            }
            expect(sentPrompts).toHaveLength(status === 'queued' ? 0 : 1)
            engine.handleSessionChildExited({
                machineId: MACHINE, namespace: NAMESPACE, sid: id, pid: PID,
                processStartMarker: START_MARKER, time: Date.now(), whileRunnerDown: true
            })
            const [prompt] = store.messages.getMessages(id, 10)
            expect(store.messages.lookupQueuedMessage(id, prompt!.id).status).toBe(status)
        } finally {
            setSystemTime()
            engine.stop()
        }
    })

    it.each([
        { prompt: 'was sent when it was due', dueIn: 60_000, isSilent: false, status: 'indeterminate', sent: 1, sentAgain: 0 },
        { prompt: 'was due while the session was silent', dueIn: 60_000, isSilent: true, status: 'queued', sent: 0, sentAgain: 1 },
        { prompt: 'is not due yet', dueIn: 120_000, isSilent: false, status: 'queued', sent: 0, sentAgain: 0 },
        { prompt: 'is not due yet and comes from an older hub', dueIn: 120_000, isOld: true, isSilent: false, status: 'queued', sent: 0, sentAgain: 0 }
    ])('finds a scheduled OpenCode prompt $status after a machine restart if it $prompt', async ({ dueIn, isOld, isSilent, status, sent, sentAgain }) => {
        const sentPrompts: unknown[] = []
        const rooms = new Map<string, Set<string>>()
        const { engine, store } = createEngine(rooms, undefined, sentPrompts)
        try {
            registerMachine(engine)
            const { id } = createOwnedSession(engine, 'offline-exit', { flavor: 'opencode', opencodeSessionId: 'native' })
            rooms.set(`session:${id}`, new Set(['socket']))
            markActive(engine, id)
            const scheduledAt = Date.now() + dueIn
            if (isOld) store.messages.addMessage(id, { role: 'user', content: { type: 'text', text: 'hello' } }, 'prompt', scheduledAt)
            else await engine.sendMessage(id, { text: 'hello', localId: 'prompt', scheduledAt })
            setSystemTime(Date.now() + 61_000)
            if (!isSilent) markActive(engine, id)
            engine['expireInactive']()
            expect(sentPrompts).toHaveLength(sent)

            engine.handleSessionChildExited({
                machineId: MACHINE, namespace: NAMESPACE, sid: id, pid: PID,
                processStartMarker: START_MARKER, time: Date.now(), whileRunnerDown: true
            })
            expect(store.messages.lookupQueuedMessage(id, 'prompt').status).toBe(status)
            markActive(engine, id)
            engine['expireInactive']()
            expect(sentPrompts).toHaveLength(sent + sentAgain)
        } finally {
            setSystemTime()
            engine.stop()
        }
    })

    it('holds remote OpenCode input after expiry', () => {
        const { engine, store } = createEngine(new Map())
        try {
            registerMachine(engine)
            const { id } = createOwnedSession(engine, 'offline-exit', { flavor: 'opencode', opencodeSessionId: 'native' })
            markActive(engine, id)
            store.messages.addMessage(id, { role: 'user', content: { type: 'text', text: 'hello' } }, 'pending')
            engine['sessionCache'].expireInactive(Date.now() + 310_000)
            expect(engine.getSession(id)?.active).toBe(false)
            expect(engine.handleSessionChildExited({
                machineId: MACHINE, namespace: NAMESPACE, sid: id, pid: PID,
                processStartMarker: START_MARKER, time: Date.now()
            })).toBe(false)
            markActive(engine, id)
            expect(store.messages.lookupQueuedMessage(id, 'pending').status).toBe('indeterminate')
            expect(store.messages.getImmediateQueuedLocalMessages(id)).toHaveLength(0)
        } finally {
            engine.stop()
        }
    })

    it('holds remote OpenCode input after reservation', async () => {
        const { engine, store } = createEngine(new Map())
        try {
            registerMachine(engine)
            const { id } = createOwnedSession(engine, 'offline-exit', { flavor: 'opencode', opencodeSessionId: 'native' })
            markActive(engine, id)
            const reserved = engine.reserveOpenCodeClearSession(id, NAMESPACE)
            if (reserved.type !== 'success') throw new Error('reservation failed')
            await engine.sendMessage(id, { text: 'hello', localId: 'pending' })
            expect(store.messages.getMessages(reserved.sessionId, 10)).toHaveLength(1)
            expect(engine.handleSessionChildExited({
                machineId: MACHINE, namespace: NAMESPACE, sid: id, pid: PID,
                processStartMarker: START_MARKER, time: Date.now()
            })).toBe(true)
            markActive(engine, id)
            expect(store.messages.lookupQueuedMessage(id, 'pending').status).toBe('indeterminate')
            expect(store.messages.getImmediateQueuedLocalMessages(id)).toHaveLength(0)
        } finally {
            engine.stop()
        }
    })

    it('marks the current owner inactive instead of waiting for the keep-alive grace', () => {
        const { engine } = createEngine()
        try {
            registerMachine(engine)
            const session = createOwnedSession(engine, 'child-exit-current-owner')
            markActive(engine, session.id)

            expect(engine.getSession(session.id)?.active).toBe(true)
            expect(engine.getSession(session.id)?.thinking).toBe(true)

            const handled = engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: START_MARKER,
                time: Date.now()
            })

            expect(handled).toBe(true)
            const after = engine.getSession(session.id)
            expect(after?.active).toBe(false)
            expect(after?.thinking).toBe(false)
            // "inactive, not archived": the row stays resumable.
            expect(after?.metadata?.lifecycleState).toBe('running')
            expect(after?.metadata?.archivedBy).toBeUndefined()
        } finally {
            engine.stop()
        }
    })

    it('expires the session at once, without ending it, when its process was found gone at runner start', () => {
        const { engine, store, events } = createEngine()
        try {
            registerMachine(engine)
            const session = createOwnedSession(engine, 'child-exit-while-runner-down')
            markActive(engine, session.id)
            const lastHeardAt = engine.getSession(session.id)!.activeAt

            engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: START_MARKER,
                time: lastHeardAt + 240_000,
                whileRunnerDown: true
            })

            expect(engine.getSession(session.id)).toMatchObject({ active: false, thinking: false, activeAt: lastHeardAt })
            expect(store.turns.list(NAMESPACE, 0, lastHeardAt + 1)).toMatchObject([{ endReason: 'expired', endedAt: lastHeardAt }])
            expect(events.some((event) => event.type === 'session-ended')).toBe(false)
        } finally {
            engine.stop()
        }
    })

    it('ignores a late notice about an older pid after the session was resumed elsewhere', () => {
        const { engine } = createEngine()
        try {
            registerMachine(engine)
            const session = createOwnedSession(engine, 'child-exit-stale-pid')
            markActive(engine, session.id)

            // Resume elsewhere: same row, new process generation in metadata.
            engine.handleSessionEnd({ sid: session.id, time: Date.now(), reason: 'terminated' })
            const resumedPid = PID + 1
            const current = engine.getSession(session.id)!
            current.metadata = {
                ...current.metadata!,
                hostPid: resumedPid,
                hostStartMarker: 'Tue Jan  2 00:00:00 2024'
            }
            markActive(engine, session.id)

            const handled = engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: START_MARKER,
                time: Date.now()
            })

            expect(handled).toBe(false)
            expect(engine.getSession(session.id)?.active).toBe(true)
        } finally {
            engine.stop()
        }
    })

    it('ignores a reused pid whose process generation differs', () => {
        const { engine } = createEngine()
        try {
            registerMachine(engine)
            const session = createOwnedSession(engine, 'child-exit-stale-marker')
            markActive(engine, session.id)

            const handled = engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: 'Wed Jan  3 00:00:00 2024',
                time: Date.now()
            })

            expect(handled).toBe(false)
            expect(engine.getSession(session.id)?.active).toBe(true)
        } finally {
            engine.stop()
        }
    })

    it('ignores a no-marker notice older than the current owner registration when the session has no start marker', () => {
        const { engine } = createEngine()
        try {
            registerMachine(engine)
            // sessionFactory leaves hostStartMarker undefined when the
            // start-marker probe fails, so the guard must fall back to time.
            const firstRegistrationAt = Date.now() - 5_000
            const session = createOwnedSession(engine, 'child-exit-no-marker-stale', {
                hostStartMarker: undefined,
                lifecycleStateSince: firstRegistrationAt
            })
            markActive(engine, session.id)

            // The pid was reused: a new owner generation re-registered the same
            // pid (still without a marker) after the old process had exited.
            const reregisteredAt = Date.now() - 1_000
            const current = engine.getSession(session.id)!
            current.metadata = {
                ...current.metadata!,
                hostPid: PID,
                hostStartMarker: undefined,
                lifecycleStateSince: reregisteredAt
            }

            const staleHandled = engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: undefined,
                time: firstRegistrationAt + 1_000
            })
            expect(staleHandled).toBe(false)
            expect(engine.getSession(session.id)?.active).toBe(true)

            // A notice at or after the current owner's registration is about
            // the live owner and must still deactivate immediately.
            const handled = engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: undefined,
                time: Date.now()
            })
            expect(handled).toBe(true)
            expect(engine.getSession(session.id)?.active).toBe(false)
            expect(engine.getSession(session.id)?.thinking).toBe(false)
        } finally {
            engine.stop()
        }
    })

    it('ignores a notice carrying a marker when the session registered none', () => {
        const { engine } = createEngine()
        try {
            registerMachine(engine)
            const session = createOwnedSession(engine, 'child-exit-notice-marker-only', {
                hostStartMarker: undefined
            })
            markActive(engine, session.id)

            const handled = engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: 'Wed Jan  3 00:00:00 2024',
                time: Date.now()
            })

            expect(handled).toBe(false)
            expect(engine.getSession(session.id)?.active).toBe(true)
        } finally {
            engine.stop()
        }
    })

    it('ignores notices from a different machine or namespace', () => {
        const { engine } = createEngine()
        try {
            registerMachine(engine)
            const session = createOwnedSession(engine, 'child-exit-cross-machine')
            markActive(engine, session.id)

            expect(engine.handleSessionChildExited({
                machineId: 'machine-2',
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: START_MARKER,
                time: Date.now()
            })).toBe(false)
            expect(engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: 'other',
                sid: session.id,
                pid: PID,
                processStartMarker: START_MARKER,
                time: Date.now()
            })).toBe(false)
            expect(engine.getSession(session.id)?.active).toBe(true)
        } finally {
            engine.stop()
        }
    })

    it('is a no-op for an already inactive session', () => {
        const { engine, events } = createEngine()
        try {
            registerMachine(engine)
            const session = createOwnedSession(engine, 'child-exit-already-inactive')

            expect(engine.getSession(session.id)?.active).toBe(false)
            expect(engine.handleSessionChildExited({
                machineId: MACHINE,
                namespace: NAMESPACE,
                sid: session.id,
                pid: PID,
                processStartMarker: START_MARKER,
                time: Date.now()
            })).toBe(false)
            expect(events.filter((event) => event.type === 'session-ended')).toHaveLength(0)
        } finally {
            engine.stop()
        }
    })
})

describe('HAPI_CONTINUE_INTERRUPTED_SESSIONS', () => {
    async function restartMachine(options: { thinking: boolean; promptWhileDown?: boolean; hubToo?: boolean; duplicate?: boolean; openedInTerminal?: boolean }) {
        let { engine, store } = createEngine(new Map())
        const resumed: string[] = []
        try {
            registerMachine(engine)
            const { id } = createOwnedSession(engine, 'cut-off')
            markActive(engine, id, options.thinking)
            const pids = new Map([[id, PID]])
            if (options.duplicate) {
                const duplicate = createOwnedSession(engine, 'duplicate', { hostPid: PID + 1 })
                markActive(engine, duplicate.id, false)
                pids.set(duplicate.id, PID + 1)
            }
            if (options.promptWhileDown) await engine.sendMessage(id, { text: 'hello', localId: 'while-down' })
            if (options.hubToo) {
                engine.stop()
                const aWeekAgo = Date.now() - 7 * 24 * 60 * 60_000
                store['db'].prepare('UPDATE sessions SET created_at = ?, active_at = ?').run(aWeekAgo, aWeekAgo)
                engine = createEngine(new Map(), store).engine
                registerMachine(engine)
            }
            engine.resumeSession = async (sessionId) => {
                resumed.push(sessionId)
                markActive(engine, sessionId, false)
                return { type: 'success', sessionId }
            }
            for (const [sid, pid] of pids) {
                engine.handleSessionChildExited({
                    machineId: MACHINE, namespace: NAMESPACE, sid, pid,
                    processStartMarker: START_MARKER, time: Date.now(), whileRunnerDown: true
                })
            }
            await new Promise((resolve) => setTimeout(resolve, 20))
            if (options.openedInTerminal) {
                await engine.prepareLocalResume(id, NAMESPACE)
                setSystemTime(Date.now() + 5 * 60_000)
                registerMachine(engine)
                markActive(engine, id, false)
            }
            engine['expireInactive']()
            await new Promise((resolve) => setTimeout(resolve, 20))
            return {
                resumed: resumed.length,
                prompts: engine.getSessions().flatMap((session) => store.messages.getMessages(session.id, 10)).map((message) => message.content)
            }
        } finally {
            engine.stop()
        }
    }

    afterEach(() => {
        delete process.env.HAPI_CONTINUE_INTERRUPTED_SESSIONS
        setSystemTime()
    })

    it('reopens a session that was cut off mid-turn and tells the agent to continue', async () => {
        process.env.HAPI_CONTINUE_INTERRUPTED_SESSIONS = '1'
        expect(await restartMachine({ thinking: true })).toMatchObject({
            resumed: 1,
            prompts: [{ role: 'user', content: { text: CONTINUE_PROMPT }, meta: { sentFrom: 'hapi-system' } }]
        })
    })

    it('does so after the hub restarted too, however long ago the session was stored as active', async () => {
        process.env.HAPI_CONTINUE_INTERRUPTED_SESSIONS = '1'
        expect(await restartMachine({ thinking: true, hubToo: true })).toMatchObject({
            resumed: 1,
            prompts: [{ content: { text: CONTINUE_PROMPT } }]
        })
    })

    it('does so in the duplicate that the session is merged into when it expires', async () => {
        process.env.HAPI_CONTINUE_INTERRUPTED_SESSIONS = '1'
        expect(await restartMachine({ thinking: true, duplicate: true })).toMatchObject({
            resumed: 1,
            prompts: [{ content: { text: CONTINUE_PROMPT } }]
        })
    })

    /** A prompt for the cut-off session is still being translated when its machine goes down. Later the session is merged into another one. */
    async function mergeWhileTranslating(beforeMerge: (engine: SyncEngine, otherId: string, translate: () => Promise<void>) => Promise<void>) {
        const { engine, store } = createEngine(new Map())
        const settle = () => new Promise((resolve) => setTimeout(resolve, 20))
        try {
            registerMachine(engine)
            const { id } = createOwnedSession(engine, 'cut-off', { translateInput: true })
            markActive(engine, id)
            const other = createOwnedSession(engine, 'other', { claudeSessionId: 'claude-session-2', translateInput: false })
            engine.resumeSession = async (sessionId) => {
                markActive(engine, sessionId, false)
                return { type: 'success', sessionId }
            }
            let finish!: (text: string) => void
            Object.assign(engine['messageService'], {
                inputTranslation: new InputTranslationService({ translate: () => new Promise((resolve) => { finish = resolve }) })
            })
            const prompt = engine.sendMessage(id, { text: '你好', localId: 'translated' })
            await settle()
            const translate = async () => { finish('Hello'); await prompt; await settle() }
            engine.handleSessionChildExited({
                machineId: MACHINE, namespace: NAMESPACE, sid: id, pid: PID,
                processStartMarker: START_MARKER, time: Date.now(), whileRunnerDown: true
            })
            await settle()
            await beforeMerge(engine, other.id, translate)
            await engine['sessionCache'].mergeSessions(id, other.id, NAMESPACE)
            engine['expireInactive']()
            await settle()
            const prompts = () => store.messages.getMessages(other.id, 10)
                .map((message) => (message.content as { content: { text: string } }).content.text)
            const untilTranslated = prompts()
            await translate()
            return { untilTranslated, prompts: prompts() }
        } finally {
            engine.stop()
        }
    }

    it('waits for a prompt that was still being translated when the session was merged', async () => {
        process.env.HAPI_CONTINUE_INTERRUPTED_SESSIONS = '1'
        expect(await mergeWhileTranslating(async () => {})).toEqual({
            untilTranslated: [],
            prompts: ['Hello', CONTINUE_PROMPT]
        })
    })

    it.each(['before', 'after'])('leaves the session alone if the other one was sent a newer prompt, translated %s the merge', async (when) => {
        process.env.HAPI_CONTINUE_INTERRUPTED_SESSIONS = '1'
        const { prompts } = await mergeWhileTranslating(async (engine, otherId, translate) => {
            await engine.sendMessage(otherId, { text: 'newer', localId: 'newer' })
            if (when === 'before') await translate()
        })
        expect(prompts).toEqual(when === 'before' ? ['Hello', 'newer'] : ['newer', 'Hello'])
    })

    it('leaves a session to the terminal that is opening it', async () => {
        process.env.HAPI_CONTINUE_INTERRUPTED_SESSIONS = '1'
        expect(await restartMachine({ thinking: true, openedInTerminal: true })).toEqual({ resumed: 0, prompts: [] })
    })

    it('sends a prompt that came due in the meantime before it tells the agent to continue', async () => {
        process.env.HAPI_CONTINUE_INTERRUPTED_SESSIONS = '1'
        const sentPrompts: Array<{ body: { message: { localId: string } } }> = []
        const { engine } = createEngine(new Map(), undefined, sentPrompts)
        try {
            registerMachine(engine)
            const { id } = createOwnedSession(engine, 'cut-off')
            markActive(engine, id)
            const scheduledAt = Date.now() + 10
            await engine.sendMessage(id, { text: 'hello', localId: 'scheduled', scheduledAt })
            engine.handleSessionChildExited({
                machineId: MACHINE, namespace: NAMESPACE, sid: id, pid: PID,
                processStartMarker: START_MARKER, time: Date.now(), whileRunnerDown: true
            })
            engine.resumeSession = async (sessionId) => {
                await new Promise((resolve) => setTimeout(resolve, scheduledAt - Date.now() + 5))
                sentPrompts.length = 0
                markActive(engine, sessionId, false)
                return { type: 'success', sessionId }
            }
            engine['expireInactive']()
            await new Promise((resolve) => setTimeout(resolve, 40))
            expect(sentPrompts.map(({ body }) => body.message.localId)).toEqual(['scheduled', expect.stringMatching(/^hapi-continue:/)])
        } finally {
            engine.stop()
        }
    })

    it('leaves an idle session closed', async () => {
        process.env.HAPI_CONTINUE_INTERRUPTED_SESSIONS = '1'
        expect(await restartMachine({ thinking: false })).toEqual({ resumed: 0, prompts: [] })
    })

    it('leaves an idle session closed that was sent a prompt while the machine was down', async () => {
        process.env.HAPI_CONTINUE_INTERRUPTED_SESSIONS = '1'
        expect(await restartMachine({ thinking: false, promptWhileDown: true })).toMatchObject({
            resumed: 0,
            prompts: [{ content: { text: 'hello' } }]
        })
    })

    it('is off by default', async () => {
        expect(await restartMachine({ thinking: true })).toEqual({ resumed: 0, prompts: [] })
    })
})
