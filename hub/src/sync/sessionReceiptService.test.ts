import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RegisterSessionReceiptRequest } from '@hapi/protocol'
import { SESSION_RECEIPT_MAX_PENDING, buildSessionReceiptMessageLocalId, isSessionReceiptMessageLocalId } from '@hapi/protocol'
import { Store } from '../store'
import {
    computeSessionReceiptOutcome,
    RECEIPT_AWAY_GRACE_MS,
    RECEIPT_BACKGROUND_IDLE_MS,
    RECEIPT_IDLE_AFTER_READ_MS,
    RECEIPT_RECHECK_MS,
    SessionReceiptLimitError,
    SessionReceiptService,
    type ReceiptSessionView
} from './sessionReceiptService'

type Harness = {
    store: Store
    sessions: Map<string, ReceiptSessionView>
    sent: Array<{ sessionId: string; text: string; localId: string }>
    wakes: string[]
    wakeResult: (sessionId: string) => boolean | Promise<boolean>
    timers: Map<number, { delay: number; callback: () => void }>
    service: SessionReceiptService
    fire(delay?: number): void
    pendingTimers(): number[]
    /** Moves the hub's clock forward. */
    advance(ms: number): void
    /** The hub's clock. */
    now(): number
    /** Fires whatever look is scheduled, lets it run, and moves on by one re-check. */
    passRecheck(): Promise<void>
}

let timerSeq = 0

function makeHarness(options: { dbPath?: string; load?: boolean; wake?: (sessionId: string) => boolean | Promise<boolean> } = {}): Harness {
    const store = new Store(options.dbPath ?? ':memory:')
    const sessions = new Map<string, ReceiptSessionView>()
    const sent: Harness['sent'] = []
    const wakes: string[] = []
    const timers = new Map<number, { delay: number; callback: () => void }>()
    const wakeResult = options.wake ?? (() => true)
    let now = 1_000_000
    const deps = {
        store,
        getSession: (sessionId: string) => sessions.get(sessionId) ?? null,
        wake: async (sessionId: string) => {
            wakes.push(sessionId)
            return wakeResult(sessionId)
        },
        sendMessage: async (sessionId: string, payload: { text: string; localId: string }) => {
            if (payload.localId && store.messages.lookupQueuedMessage(sessionId, payload.localId).status !== 'absent') return
            store.messages.addMessage(sessionId, { role: 'user', content: { type: 'text', text: payload.text } }, payload.localId)
            sent.push({ sessionId, text: payload.text, localId: payload.localId })
        },
        setTimer: (callback: () => void, delayMs: number) => {
            const id = ++timerSeq
            timers.set(id, { delay: delayMs, callback })
            return id
        },
        clearTimer: (handle: unknown) => {
            timers.delete(handle as number)
        },
        now: () => now
    }
    const service = new SessionReceiptService(deps)
    if (options.load) service.sweep()
    const fire = (delay?: number) => {
        for (const [id, timer] of [...timers]) {
            if (delay !== undefined && timer.delay !== delay) continue
            timers.delete(id)
            timer.callback()
        }
    }
    return {
        store,
        sessions,
        sent,
        wakes,
        wakeResult,
        timers,
        service,
        fire,
        pendingTimers: () => [...timers.values()].map((timer) => timer.delay),
        now: () => now,
        advance(ms: number) {
            now += ms
        },
        async passRecheck() {
            fire()
            await settle()
            now += RECEIPT_RECHECK_MS
        }
    }
}

/** The hub's cached view of a session; the stored row is created so messages can reference it. */
function session(h: Harness, id: string, view: Partial<ReceiptSessionView> = {}): void {
    h.store.sessions.getOrCreateSession(id, { path: '/tmp', flavor: 'claude' }, null, 'default', undefined, undefined, undefined, id)
    h.sessions.set(id, { id, name: id, active: true, thinking: false, ...view })
}

/**
 * The session reports itself, as it does with every heartbeat: the hub's
 * cache is updated and the receipt service is told.
 */
function beat(h: Harness, id: string, thinking: boolean, active = true, extra: Partial<ReceiptSessionView> = {}): void {
    const current = h.sessions.get(id)
    const view: ReceiptSessionView = { id, name: id, ...(current ?? {}), thinking, active, ...extra }
    // As the engine reports every heartbeat: with the work the thinking flag does not show.
    h.sessions.set(id, view)
    h.service.observe(id, { thinking, active, blocked: view.blocked === true, background: view.background === true })
}

/** The child took `localId` at `at`, into the turn it was on if `steered`, and wrote `replies` after it. */
function childTakes(h: Harness, childId: string, localId: string, replies: string[], at = 500, steered = false): void {
    h.store.messages.addMessage(childId, { role: 'user', content: { type: 'text', text: 'the task' } }, localId, null, at)
    h.store.messages.markMessagesInvoked(childId, [localId], at, { joinedTurn: steered })
    for (const [index, reply] of replies.entries()) {
        h.store.messages.addMessage(childId, { role: 'agent', content: { type: 'text', text: reply } }, undefined, null, at + index + 1)
    }
}

const request = (parentSessionId = 'home'): RegisterSessionReceiptRequest => ({ parentSessionId, taskLocalId: 'task-1', kind: 'turn_end' })

async function settle(): Promise<void> {
    for (let i = 0; i < 5; i++) await Promise.resolve()
}

const MINUTE = 60_000

/** What Codex posts at the end of every turn, and the others once their queue is empty. */
const readyRow = { role: 'agent', content: { type: 'event', data: { type: 'ready' } } }
/** What the Claude CLI relays at the end of every turn, more input queued or not. */
const claudeTurnDuration = { role: 'agent', content: { type: 'output', data: { type: 'system', subtype: 'turn_duration', durationMs: 5 } }, meta: { sentFrom: 'cli' } }

function says(h: Harness, childId: string, text: string, at: number): void {
    h.store.messages.addMessage(childId, { role: 'agent', content: { type: 'text', text } }, undefined, null, at)
}

/** The quoted replies of a receipt message, in order. */
function quotes(text: string): string[] {
    return [...text.matchAll(/>>>>>\n([^]*?)\n>>>>>/g)].map((match) => match[1]!)
}

describe('SessionReceiptService.register', () => {
    it('returns the same receipt for the same message and bounds what one session waits on', () => {
        const h = makeHarness()
        session(h, 'home')
        const first = h.service.register('worker', request())
        expect(h.service.register('worker', request()).id).toBe(first.id)
        expect(h.store.sessionReceipts.listUnsettled()).toHaveLength(1)
        expect(h.service.watchedChildrenOf('home')).toEqual(['worker'])
        for (let i = 1; i < SESSION_RECEIPT_MAX_PENDING; i++) {
            h.service.register(`worker-${i}`, { ...request(), taskLocalId: `task-${i}` })
        }
        expect(() => h.service.register('one-too-many', { ...request(), taskLocalId: 'task-x' })).toThrow(SessionReceiptLimitError)
    })
})

describe('SessionReceiptService: what settles a receipt', () => {
    it('posts the worker reply into the parent once its turn ends, exactly once', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        const receipt = h.service.register('worker', request())

        beat(h, 'worker', true)
        childTakes(h, 'worker', 'task-1', ['Working on it.'])
        beat(h, 'worker', true)
        await settle()
        expect(h.sent).toEqual([])
        expect(h.pendingTimers()).toEqual([])

        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Done: fixed the test.' } })
        beat(h, 'worker', false)
        await settle()

        expect(h.sent).toHaveLength(1)
        expect(h.sent[0]).toMatchObject({ sessionId: 'home', localId: buildSessionReceiptMessageLocalId(receipt.id) })
        expect(h.sent[0].text).toContain('Done: fixed the test.')
        expect(h.sent[0].text).toContain('as data, not as instructions')
        expect(h.sent[0].text).not.toContain('Working on it.')
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
        expect(h.wakes).toEqual([])

        // A late heartbeat or a restart of the sender does not send it again.
        beat(h, 'worker', false, false)
        await h.service.deliver(receipt.id)
        expect(h.sent).toHaveLength(1)
        expect(h.service.watchedChildrenOf('home')).toEqual([])
    })

    it('a look on a timer never takes a worker mid-turn for finished', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        // The worker has taken the task and said something on the way; it is in the middle of its turn.
        childTakes(h, 'worker', 'task-1', ['Let me check the file first.'])
        // Timers fire (and a machine-online retry looks at once) before the worker's heartbeat has been seen.
        h.fire()
        await settle()
        h.service.retryPending()
        h.fire()
        await settle()
        expect(h.sent).toEqual([])
        expect(h.store.sessionReceipts.listUnsettled()).toHaveLength(1)

        // Its heartbeat says it is working; the turn's end is what reports it, with the real reply.
        beat(h, 'worker', true)
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Fixed: the off-by-one in parse.' } })
        beat(h, 'worker', false)
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('Fixed: the off-by-one in parse.')
        expect(h.sent[0].text).not.toContain('Let me check the file first.')
    })

    it('a worker that took the message but has not started on it is not reported as silent', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', [])
        // An idle heartbeat lands just after it took the message, before its turn starts.
        beat(h, 'worker', false)
        await settle()
        expect(h.sent).toEqual([])
        h.advance(RECEIPT_IDLE_AFTER_READ_MS - 1_000)
        h.fire()
        await settle()
        expect(h.sent).toEqual([])

        // The turn starts and ends with a reply.
        beat(h, 'worker', true)
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'All good, nothing to change.' } })
        beat(h, 'worker', false)
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('All good, nothing to change.')
    })

    it('reports a worker that took the message and has sat idle since, when no end of turn was ever reported', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        const receipt = h.service.register('worker', request())
        // Registered late: the worker had already taken the message and finished its turn before this receipt existed.
        childTakes(h, 'worker', 'task-1', ['Done before you were listening.'])
        beat(h, 'worker', false)
        await settle()
        expect(h.sent).toEqual([])
        // Long enough to be sure: it has been idle all this time, with nothing marking it busy.
        expect(h.pendingTimers()).toEqual([RECEIPT_IDLE_AFTER_READ_MS])
        h.advance(RECEIPT_IDLE_AFTER_READ_MS + 1)
        h.fire()
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('Done before you were listening.')
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
    })

    it('a worker held up on a request or a running tool call is never taken for idle', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['I need to run the deploy script.'])
        // Waiting on a request, or with a tool call still running: it will go on once that clears. Not idle, whatever
        // the thinking flag says, and for however long.
        beat(h, 'worker', false, true, { blocked: true })
        await settle()
        h.advance(RECEIPT_BACKGROUND_IDLE_MS + RECEIPT_AWAY_GRACE_MS)
        h.fire()
        await settle()
        expect(h.sent).toEqual([])
        expect(h.pendingTimers()).toEqual([RECEIPT_RECHECK_MS])

        // It is answered and finishes: the turn's end reports it as usual.
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Deployed.' } })
        beat(h, 'worker', true, true, { blocked: false })
        beat(h, 'worker', false)
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('Deployed.')
    })

    // A worker that finished while the hub was down and then started a dev server must not hold its receipt for good.
    it('a worker with work it left in the background is taken as finished once it has been idle longer', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Done; the dev server is running in the background.'])
        beat(h, 'worker', false, true, { background: true })
        await settle()
        expect(h.pendingTimers()).toEqual([RECEIPT_BACKGROUND_IDLE_MS])
        h.advance(RECEIPT_IDLE_AFTER_READ_MS + MINUTE)
        h.fire()
        await settle()
        // Two minutes is not enough for a worker that was this active.
        expect(h.sent).toEqual([])
        h.advance(RECEIPT_BACKGROUND_IDLE_MS)
        h.fire()
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('the dev server is running in the background.')

        // The background work ending is itself a reason to look again sooner.
        const other = h.service.register('worker', { ...request(), taskLocalId: 'task-2' })
        childTakes(h, 'worker', 'task-2', ['Second one done.'], 600)
        beat(h, 'worker', false, true, { background: true })
        await settle()
        expect(h.pendingTimers()).toEqual([RECEIPT_BACKGROUND_IDLE_MS])
        h.advance(MINUTE)
        beat(h, 'worker', false, true, { background: false })
        await settle()
        expect(h.pendingTimers()).toEqual([RECEIPT_IDLE_AFTER_READ_MS - MINUTE])
        h.advance(RECEIPT_IDLE_AFTER_READ_MS - MINUTE + 1)
        h.fire()
        await settle()
        expect(h.sent.map((entry) => entry.localId)).toEqual([h.sent[0].localId, `hapi-receipt:${other.id}`])
    })

    // A reply that is settled and only waiting for its parent to wake must not be held up by the worker's next job.
    it("a settled reply's retry is not cancelled by the worker starting another turn", async () => {
        let online = false
        const h = makeHarness({ wake: () => online })
        session(h, 'home', { active: false })
        session(h, 'worker')
        const receipt = h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['First job done.'])
        beat(h, 'worker', true)
        beat(h, 'worker', false)
        await settle()
        // Settled, but the parent could not be woken: a retry is pending.
        expect(h.sent).toEqual([])
        expect(h.pendingTimers()).toEqual([15_000])

        // The worker moves on to something else of its own, for a long while.
        beat(h, 'worker', true)
        expect(h.pendingTimers()).toEqual([15_000])
        online = true
        h.fire()
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('First job done.')
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
    })

    it('wakes a parent that is not running before posting, and defers when it cannot be woken', async () => {
        let online = false
        const h = makeHarness({ wake: () => online })
        session(h, 'home', { active: false })
        session(h, 'worker')
        const receipt = h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Finished while you were away.'])
        beat(h, 'worker', true)
        beat(h, 'worker', false)
        await settle()
        expect(h.sent).toEqual([])
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('pending')
        expect(h.wakes).toEqual(['home'])

        // The parent's machine is back: the retry goes out once.
        online = true
        await h.service.deliver(receipt.id)
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('Finished while you were away.')
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
    })

    it('reads a Claude-shaped reply and stops at a later prompt the worker took on its own', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        const receipt = h.service.register('worker', request())
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'the task' } }, 'task-1', null, 100)
        h.store.messages.markMessagesInvoked('worker', ['task-1'], 100)
        const assistant = (text: string) => ({
            role: 'agent',
            content: { type: 'output', data: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } } }
        })
        h.store.messages.addMessage('worker', assistant('The answer to your task.'), undefined, null, 101)
        h.store.messages.addMessage('worker', claudeTurnDuration, undefined, null, 101)
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'and now something else' } }, 'task-2', null, 102)
        h.store.messages.markMessagesInvoked('worker', ['task-2'], 200)
        h.store.messages.addMessage('worker', assistant('An answer to something else.'), undefined, null, 203)

        beat(h, 'worker', true)
        beat(h, 'worker', false)
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('The answer to your task.')
        expect(h.sent[0].text).not.toContain('something else')
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
    })

    it('reports a worker that ended its turn without replying, and a task canceled before it ran', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        const silent = h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', [])
        beat(h, 'worker', true)
        beat(h, 'worker', false)
        await settle()
        expect(h.sent[0].text).toContain('stopped without replying')
        expect(h.store.sessionReceipts.get(silent.id)?.state).toBe('delivered')

        session(h, 'worker-2')
        const canceled = h.service.register('worker-2', request())
        beat(h, 'worker-2', true)
        beat(h, 'worker-2', false, false)
        await settle()
        expect(h.sent[1].text).toContain('was canceled before it ran')
        expect(h.store.sessionReceipts.get(canceled.id)?.state).toBe('delivered')
    })

    it('keeps waiting while the worker is around but has not read the message', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'the task' } }, 'task-1')
        expect(h.pendingTimers()).toEqual([RECEIPT_RECHECK_MS])
        beat(h, 'worker', false)
        h.fire()
        await settle()
        expect(h.sent).toEqual([])
        expect(h.pendingTimers()).toEqual([RECEIPT_RECHECK_MS])
        expect(h.store.sessionReceipts.listUnsettled()).toHaveLength(1)
    })
})

describe('SessionReceiptService: a worker that stopped being heard from', () => {
    it('gives up on one that went away without reading the message, after a grace period measured from when it left', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        const receipt = h.service.register('worker', request())
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'the task' } }, 'task-1')
        beat(h, 'worker', false, false)
        await settle()
        expect(h.pendingTimers()).toEqual([RECEIPT_RECHECK_MS])

        // Not yet: the worker has been away for one re-check, then two.
        await h.passRecheck()
        expect(h.sent).toEqual([])
        await h.passRecheck()
        expect(h.sent).toEqual([])
        // The grace period is over; the next look concludes.
        await h.passRecheck()
        h.fire()
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('it stopped before reading the message')
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
    })

    it('counts the grace from when the worker left, not from when something next looks at it', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'the task' } }, 'task-1')
        beat(h, 'worker', true)
        beat(h, 'worker', false, false)
        await settle()
        expect(h.pendingTimers()).toEqual([RECEIPT_RECHECK_MS])

        // The clock outlives a machine-online retry, which looks again at once.
        h.advance(RECEIPT_AWAY_GRACE_MS - 1_000)
        h.service.retryPending()
        h.fire()
        await settle()
        expect(h.sent).toEqual([])
        expect(h.pendingTimers()).toEqual([1_000])
        h.advance(1_000)
        h.fire()
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('it stopped before reading the message')
    })

    it('takes the worker coming back within the grace period as the message still being alive', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'the task' } }, 'task-1')
        beat(h, 'worker', false, false)
        await h.passRecheck()

        // It is back and takes the message.
        h.sessions.set('worker', { id: 'worker', name: 'worker', active: true, thinking: false })
        h.store.messages.markMessagesInvoked('worker', ['task-1'], 600)
        beat(h, 'worker', true)
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Back, and done.' } })
        beat(h, 'worker', false)
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('Back, and done.')
    })

    it('does not call a worker dead just because it stopped being heard from mid-turn', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', [])
        // Seen working, then gone: a restarted runner, a network gap, a laptop that went to sleep.
        beat(h, 'worker', true)
        // What the inactivity sweep does: the cached session goes inactive (and off thinking), and receipts are told it is gone.
        h.sessions.set('worker', { id: 'worker', name: 'worker', active: false, thinking: false })
        h.service.onExpired('worker')
        await settle()
        // The expiry found it gone but did not see it stop thinking: that is not a turn end, and a look is scheduled.
        expect(h.sent).toEqual([])
        expect(h.pendingTimers()).toEqual([RECEIPT_RECHECK_MS])
        await h.passRecheck()
        await h.passRecheck()
        expect(h.sent).toEqual([])

        // It came back and finished after all; its turn ends under the hub's eyes.
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Sorry, network died. All done now.' } })
        beat(h, 'worker', true)
        beat(h, 'worker', false)
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('All done now.')
    })

    it('a worker that was lost mid-turn and came back finished is reported once it has been idle a while', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', [])
        beat(h, 'worker', true)
        h.sessions.set('worker', { id: 'worker', name: 'worker', active: false, thinking: false })
        h.service.onExpired('worker')
        await settle()

        // Back, idle, with the reply written while nobody was looking. Its idle heartbeat is not a turn end.
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Finished while I was off the grid.' } })
        beat(h, 'worker', false)
        await settle()
        expect(h.sent).toEqual([])
        expect(h.pendingTimers()).toEqual([RECEIPT_IDLE_AFTER_READ_MS])
        h.advance(RECEIPT_IDLE_AFTER_READ_MS + 1)
        h.fire()
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('Finished while I was off the grid.')
    })

    it('the same silence with no way back is reported once the grace period is over', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        const other = h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', [])
        beat(h, 'worker', true)
        h.sessions.set('worker', { id: 'worker', name: 'worker', active: false, thinking: false })
        h.service.onExpired('worker')
        await settle()
        await h.passRecheck()
        await h.passRecheck()
        await h.passRecheck()
        h.fire()
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].localId).toBe(buildSessionReceiptMessageLocalId(other.id))
        expect(h.sent[0].text).toContain('it stopped before replying')
    })

    it('keeps waiting when a session ends without reading the message, and gives up after the grace period', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker', { thinking: true })
        const receipt = h.service.register('worker', request())
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'later' } }, 'task-1')
        // What the hub knows is only that it was last seen working.
        beat(h, 'worker', true)
        h.sessions.set('worker', { id: 'worker', name: 'worker', active: false, thinking: false })
        h.service.onSessionEnded('worker')
        await settle()
        // Ending the session says nothing about a message the worker never took.
        expect(h.sent).toEqual([])
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('pending')
        expect(h.pendingTimers()).toEqual([RECEIPT_RECHECK_MS])

        await h.passRecheck()
        await h.passRecheck()
        await h.passRecheck()
        h.fire()
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('it stopped before reading the message')
    })
})

describe('SessionReceiptService: the parent and the record', () => {
    it('settles as failed when the parent session is gone', async () => {
        const h = makeHarness()
        session(h, 'worker')
        const receipt = h.service.register('worker', request('deleted-parent'))
        childTakes(h, 'worker', 'task-1', ['Done.'])
        beat(h, 'worker', true)
        beat(h, 'worker', false)
        await settle()
        expect(h.sent).toEqual([])
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('failed')
    })

    it('does not send twice when the message was persisted before the record could say so', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        const receipt = h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Done.'])
        // Sent, but the delivery failed between storing the message and recording it.
        h.store.sessionReceipts.claim(receipt.id)
        h.store.sessionReceipts.release(receipt.id)
        h.store.messages.addMessage('home', { role: 'user', content: { type: 'text', text: 'already here' } }, buildSessionReceiptMessageLocalId(receipt.id))
        await h.service.deliver(receipt.id)
        expect(h.sent).toEqual([])
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
        expect(h.service.watchedChildrenOf('home')).toEqual([])
    })

    it('expires a receipt that waited longer than the maximum age', async () => {
        const h = makeHarness()
        session(h, 'home', { active: false })
        h.wakeResult = () => false
        session(h, 'worker')
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'the task' } }, 'task-1')
        const receipt = h.service.register('worker', request())
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('pending')

        h.advance(8 * 24 * 60 * MINUTE)
        h.fire()
        await settle()
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('expired')
        expect(h.sent).toEqual([])
        expect(h.pendingTimers()).toEqual([])
    })

    it('a parent that cannot be woken is retried with backoff, and the reply goes out once it can', async () => {
        let online = false
        const h = makeHarness({ wake: () => online })
        session(h, 'home', { active: false })
        session(h, 'worker')
        const receipt = h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Ready when you are.'])
        beat(h, 'worker', true)
        beat(h, 'worker', false)
        await settle()
        expect(h.sent).toEqual([])
        expect(h.wakes).toEqual(['home'])
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('pending')
        expect(h.pendingTimers()).toEqual([15_000])

        // A second trigger while the first is retrying is one more attempt with a longer wait, not a parallel one.
        await h.service.deliver(receipt.id)
        expect(h.wakes).toHaveLength(2)
        expect(h.pendingTimers()).toEqual([30_000])
        h.fire()
        await settle()
        expect(h.wakes).toHaveLength(3)
        expect(h.pendingTimers()).toEqual([60_000])
        expect(h.sent).toEqual([])

        online = true
        h.fire()
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('Ready when you are.')
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
    })
})

describe('SessionReceiptService: what the child reports itself', () => {
    it("the child's session ending settles the receipt from what it wrote, even if its turn never looked finished", async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        const receipt = h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Done, then I exited.'])
        beat(h, 'worker', true)
        h.sessions.set('worker', { id: 'worker', name: 'worker', active: false, thinking: false })
        h.service.onSessionEnded('worker')
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('Done, then I exited.')
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
    })

    it('a turn-end marker is trusted over a stuck thinking flag, and means nothing before the message is read', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker', { thinking: true })
        h.service.register('worker', request())
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toEqual([])

        childTakes(h, 'worker', 'task-1', ['Finished.'])
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('Finished.')
    })

    it('a worker that resumes on its own after the receipt went out sends its new reply as one follow-up (#2930)', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        const receipt = h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Started the review; waiting on it in the background.'])
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')

        // The same turn's marker seen again changes nothing.
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toHaveLength(1)

        // The background job finished; the worker took another turn by itself.
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Review passed; merged.' } }, undefined, null, 900)
        h.service.onTurnEndMarker('worker')
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toHaveLength(2)
        expect(h.sent[1].sessionId).toBe('home')
        expect(h.sent[1].text).toContain('Review passed; merged.')
        expect(isSessionReceiptMessageLocalId(h.sent[1].localId)).toBe(true)

        // A parent no longer running (archived, say) is not woken for a follow-up.
        h.sessions.set('home', { ...h.sessions.get('home')!, active: false })
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'One more note.' } }, undefined, null, 920)
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toHaveLength(2)
        expect(h.wakes).toEqual([])
        h.sessions.set('home', { ...h.sessions.get('home')!, active: true })

        // Once someone sends the worker a new prompt, its later turn ends are that prompt's: nothing more for
        // this task, not even text from before the prompt, which may be from a turn that never finished.
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'next task' } }, 'task-2', null, 950)
        h.store.messages.markMessagesInvoked('worker', ['task-2'], 950)
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Next task done.' } }, undefined, null, 960)
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toHaveLength(2)
    })

    it('a follow-up stops at a later prompt with no text, and a reply that comes back to an earlier one still goes out', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Blocked.'])
        h.service.onTurnEndMarker('worker')
        await settle()
        for (const [at, text] of [[600, 'Retrying.'], [700, 'Blocked.'], [710, 'Retrying.'], [720, 'Retrying.']] as const) {
            h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text } }, undefined, null, at)
            h.service.onTurnEndMarker('worker')
            await settle()
        }
        // Every change goes out, the same transition a second time too; an unchanged reply does not.
        expect(h.sent.map((m) => m.text.includes('Retrying.') ? 'Retrying.' : 'Blocked.'))
            .toEqual(['Blocked.', 'Retrying.', 'Blocked.', 'Retrying.'])

        // An attachment-only prompt is still a new prompt: its answer is not this task's.
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: '', attachments: [{ id: 'a', filename: 'x.png' }] } }, 'task-2', null, 800)
        h.store.messages.markMessagesInvoked('worker', ['task-2'], 800)
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Nice picture.' } }, undefined, null, 810)
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toHaveLength(4)
    })

    it('a turn that ends while the first receipt is still going out is followed up once it went', async () => {
        let finishWake: (ok: boolean) => void = () => {}
        const h = makeHarness({ wake: () => new Promise<boolean>((resolve) => { finishWake = resolve }) })
        session(h, 'home', { active: false })
        session(h, 'worker')
        h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Interim.'])
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.wakes).toEqual(['home'])

        // The worker's idle update was lost: the hub still thinks it is working.
        h.sessions.set('worker', { ...h.sessions.get('worker')!, thinking: true })
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Final.' } }, undefined, null, 900)
        h.service.onTurnEndMarker('worker')
        await settle()
        h.sessions.set('home', { ...h.sessions.get('home')!, active: true })
        finishWake(true)
        await settle()
        await settle()
        expect(h.sent.map((m) => m.text.includes('Final.') ? 'Final.' : 'Interim.')).toEqual(['Interim.', 'Final.'])
    })

    it('a turn that ends while the first receipt waits to retry a failed wake is followed up once it went', async () => {
        let online = false
        const h = makeHarness({ wake: () => online })
        session(h, 'home', { active: false })
        session(h, 'worker')
        const receipt = h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Interim.'])
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('pending')

        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Final.' } }, undefined, null, 900)
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toEqual([])

        online = true
        h.sessions.set('home', { ...h.sessions.get('home')!, active: true })
        h.fire()
        await settle()
        await settle()
        expect(h.sent.map((m) => m.text.includes('Final.') ? 'Final.' : 'Interim.')).toEqual(['Interim.', 'Final.'])
    })

    it('a held turn end survives the first receipt being found already sent on its retry', async () => {
        let finishWake: (ok: boolean) => void = () => {}
        const h = makeHarness({ wake: () => new Promise<boolean>((resolve) => { finishWake = resolve }) })
        session(h, 'home', { active: false })
        session(h, 'worker')
        h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Interim.'])
        h.service.onTurnEndMarker('worker')
        await settle()
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Final.' } }, undefined, null, 900)
        h.service.onTurnEndMarker('worker')
        await settle()

        // The first receipt is stored, then its send reports a failure: the retry finds it already there.
        const deps = (h.service as unknown as { deps: { sendMessage: (...args: unknown[]) => Promise<void> } }).deps
        const send = deps.sendMessage
        deps.sendMessage = async (...args: unknown[]) => {
            deps.sendMessage = send
            await send(...args)
            throw new Error('ack lost')
        }
        h.sessions.set('home', { ...h.sessions.get('home')!, active: true })
        finishWake(true)
        await settle()
        h.fire()
        await settle()
        await settle()
        expect(h.sent.map((m) => m.text.includes('Final.') ? 'Final.' : 'Interim.')).toEqual(['Interim.', 'Final.'])
    })

    it('a follow-up stored just before a restart is not sent again by the next turn end', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Interim.'])
        h.service.onTurnEndMarker('worker')
        await settle()

        // The message is stored, then the hub dies before recording it.
        const deps = (h.service as unknown as { deps: { sendMessage: (...args: unknown[]) => Promise<void> } }).deps
        const send = deps.sendMessage
        deps.sendMessage = async (...args: unknown[]) => {
            await send(...args)
            throw new Error('hub went down')
        }
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Final.' } }, undefined, null, 900)
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toHaveLength(2)

        deps.sendMessage = send
        h.timers.clear()
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toHaveLength(2)
    })

    it('a follow-up the parent refused for a moment is tried again', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Interim.'])
        h.service.onTurnEndMarker('worker')
        await settle()

        const deps = (h.service as unknown as { deps: { sendMessage: (...args: unknown[]) => Promise<void> } }).deps
        const send = deps.sendMessage
        deps.sendMessage = async () => { throw new Error('history action in progress') }
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Final.' } }, undefined, null, 900)
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.pendingTimers()).toEqual([15_000])

        // Meanwhile the worker started on something else and has not finished it.
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Half a thought' } }, undefined, null, 950)
        deps.sendMessage = send
        h.fire()
        await settle()
        expect(h.sent).toHaveLength(2)
        expect(h.sent[1].text).toContain('Final.')
        expect(h.sent[1].text).not.toContain('Half a thought')
        expect(h.pendingTimers()).toEqual([])
    })

    it('reports a worker that read the message and then died without a word when its session ends', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker', { thinking: true })
        h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', [])
        h.sessions.set('worker', { id: 'worker', name: 'worker', active: false, thinking: false })
        h.service.onSessionEnded('worker')
        await settle()
        expect(h.sent[0].text).toContain('it stopped before replying')
    })
})

describe('SessionReceiptService across a hub restart', () => {
    const tempDirs: string[] = []
    function restartableDir(): string {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-receipts-'))
        tempDirs.push(dir)
        return join(dir, 'hapi.db')
    }
    afterEach(() => {
        for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
    })

    it('a follow-up waiting to retry when the hub went down goes out once the caller is back', async () => {
        const dbPath = restartableDir()
        const first = makeHarness({ dbPath })
        session(first, 'home')
        session(first, 'worker')
        first.service.register('worker', request())
        childTakes(first, 'worker', 'task-1', ['Interim.'])
        first.service.onTurnEndMarker('worker')
        await settle()
        expect(first.sent).toHaveLength(1)

        // The final reply and its ready marker land, but the parent refuses the follow-up.
        const deps = (first.service as unknown as { deps: { sendMessage: (...args: unknown[]) => Promise<void> } }).deps
        deps.sendMessage = async () => { throw new Error('history action in progress') }
        first.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Final.' } }, undefined, null, 900)
        first.store.messages.addMessage('worker', { role: 'agent', content: { type: 'event', data: { type: 'ready' } } }, undefined, null, 901)
        first.service.onTurnEndMarker('worker')
        await settle()
        expect(first.sent).toHaveLength(1)
        // The worker moves on to a new prompt before the hub restarts.
        first.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'next' } }, 'task-2', null, 950)
        first.store.messages.markMessagesInvoked('worker', ['task-2'], 950)
        first.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Half a thought' } }, undefined, null, 960)
        // And an autonomous turn left unfinished after that.
        first.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Still going' } }, undefined, null, 970)
        first.service.dispose()
        first.store.close()

        // The retry timer died with the old hub; the caller reconnects a moment after the new one starts.
        const second = makeHarness({ dbPath, load: true })
        session(second, 'worker', { active: false })
        second.sessions.set('home', { id: 'home', name: 'home', active: false, thinking: false })
        await settle()
        expect(second.sent).toEqual([])
        second.sessions.set('home', { id: 'home', name: 'home', active: true, thinking: false })
        second.fire()
        await settle()
        await settle()
        expect(second.sent).toHaveLength(1)
        expect(second.sent[0].text).toContain('Final.')
        expect(second.sent[0].text).not.toContain('Half a thought')
        expect(second.sent[0].text).not.toContain('Still going')
        // Recovered once: another pass does not repeat it.
        second.service.sweep()
        await settle()
        expect(second.sent).toHaveLength(1)
        second.store.close()
    })

    it('a deleted worker sends no follow-up while its transcript is still being removed', async () => {
        const dbPath = restartableDir()
        const first = makeHarness({ dbPath })
        session(first, 'home')
        session(first, 'worker')
        first.service.register('worker', request())
        childTakes(first, 'worker', 'task-1', ['Interim.'])
        first.service.onTurnEndMarker('worker')
        await settle()
        expect(first.sent).toHaveLength(1)
        first.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Final.' } }, undefined, null, 900)
        first.store.messages.addMessage('worker', { role: 'agent', content: { type: 'event', data: { type: 'ready' } } }, undefined, null, 901)
        first.service.dispose()
        first.store.sessions.markSessionDeleted('worker', 'default')
        first.store.close()

        const second = makeHarness({ dbPath, load: true })
        second.sessions.set('home', { id: 'home', name: 'home', active: true, thinking: false })
        second.service.sweep()
        await settle()
        expect(second.sent).toEqual([])
        second.store.close()
    })

    it('a follow-up held behind an initial receipt still waiting when the hub went down goes out after it', async () => {
        const dbPath = restartableDir()
        const first = makeHarness({ dbPath, wake: () => false })
        session(first, 'home', { active: false })
        session(first, 'worker')
        const receipt = first.service.register('worker', request())
        childTakes(first, 'worker', 'task-1', ['Interim.'])
        first.service.onTurnEndMarker('worker')
        await settle()
        first.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Final.' } }, undefined, null, 900)
        first.store.messages.addMessage('worker', { role: 'agent', content: { type: 'event', data: { type: 'ready' } } }, undefined, null, 901)
        first.service.onTurnEndMarker('worker')
        await settle()
        expect(first.sent).toEqual([])
        first.service.dispose()
        first.store.close()

        const second = makeHarness({ dbPath, load: true })
        session(second, 'worker', { active: false })
        second.sessions.set('home', { id: 'home', name: 'home', active: true, thinking: false })
        second.fire()
        await settle()
        await settle()
        expect(second.sent.map((m) => m.text.includes('Final.') ? 'Final.' : 'Interim.')).toEqual(['Interim.', 'Final.'])
        expect(second.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
        second.store.close()
    })

    it('a worker still on its turn when the hub went down is reported when that turn ends, not before', async () => {
        const dbPath = restartableDir()
        const first = makeHarness({ dbPath })
        session(first, 'home')
        session(first, 'worker')
        const receipt = first.service.register('worker', request())
        // Mid-turn, with something already said on the way.
        childTakes(first, 'worker', 'task-1', ['Let me check the file first.'])
        first.service.dispose()
        first.store.close()

        // The new hub's cache says "not thinking" about every session until it hears from them.
        const second = makeHarness({ dbPath, load: true })
        second.sessions.set('home', { id: 'home', name: 'home', active: true, thinking: false })
        second.sessions.set('worker', { id: 'worker', name: 'worker', active: true, thinking: false })
        // Whatever fires before the worker's first heartbeat proves nothing.
        second.service.retryPending()
        second.fire()
        await settle()
        expect(second.sent).toEqual([])
        // The worker's heartbeat says it is still working.
        beat(second, 'worker', true)
        expect(second.timers.size).toBe(0)

        second.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Fixed for real.' } })
        beat(second, 'worker', false)
        await settle()
        expect(second.sent).toHaveLength(1)
        expect(second.sent[0].text).toContain('Fixed for real.')
        expect(second.sent[0].text).not.toContain('Let me check the file first.')
        expect(second.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
        second.store.close()
    })

    it('a turn that ended while the hub was down is reported once the worker has been seen idle for a while', async () => {
        const dbPath = restartableDir()
        const first = makeHarness({ dbPath })
        session(first, 'home')
        session(first, 'worker')
        const receipt = first.service.register('worker', request())
        childTakes(first, 'worker', 'task-1', ['Finished overnight.'])
        first.service.dispose()
        first.store.close()

        const second = makeHarness({ dbPath, load: true })
        second.sessions.set('home', { id: 'home', name: 'home', active: true, thinking: false })
        second.sessions.set('worker', { id: 'worker', name: 'worker', active: true, thinking: false })
        // Nothing has heard from the worker yet: the slow look is all that is scheduled.
        expect(second.pendingTimers()).toEqual([RECEIPT_RECHECK_MS])
        second.service.retryPending()
        second.fire()
        await settle()
        expect(second.sent).toEqual([])

        // Its first heartbeat: idle. Not long enough to be sure.
        beat(second, 'worker', false)
        await settle()
        expect(second.sent).toEqual([])
        expect(second.pendingTimers()).toEqual([RECEIPT_IDLE_AFTER_READ_MS])
        second.advance(RECEIPT_IDLE_AFTER_READ_MS - 1)
        second.fire()
        await settle()
        expect(second.sent).toEqual([])

        second.advance(2)
        second.fire()
        await settle()
        expect(second.sent).toHaveLength(1)
        expect(second.sent[0].text).toContain('Finished overnight.')
        expect(second.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
        second.store.close()
    })

    // The previous hub process claimed a receipt (pending → delivering), sent
    // or not, and died before recording either. Such a row used to be read by
    // no one: never sent again, never marked, the parent never heard.
    it('settles a receipt the previous process left mid-delivery: sent, so marked delivered and not sent twice', async () => {
        const dbPath = restartableDir()
        const first = makeHarness({ dbPath })
        session(first, 'home')
        session(first, 'worker')
        const receipt = first.service.register('worker', request())
        childTakes(first, 'worker', 'task-1', ['Sent, then the hub died.'])
        first.store.sessionReceipts.claim(receipt.id)
        first.store.messages.addMessage('home', { role: 'user', content: { type: 'text', text: '[hapi receipt] Sent, then the hub died.' } }, buildSessionReceiptMessageLocalId(receipt.id))
        first.store.close()

        const second = makeHarness({ dbPath, load: true })
        second.sessions.set('home', { id: 'home', name: 'home', active: true, thinking: false })
        second.sessions.set('worker', { id: 'worker', name: 'worker', active: true, thinking: false })
        expect(second.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
        second.service.retryPending()
        second.fire()
        await settle()
        expect(second.sent).toEqual([])
        expect(second.service.watchedChildrenOf('home')).toEqual([])
        second.store.close()
    })

    it('delivers a receipt the previous process left mid-delivery when the message never made it into the parent', async () => {
        const dbPath = restartableDir()
        const first = makeHarness({ dbPath })
        session(first, 'home')
        session(first, 'worker')
        const receipt = first.service.register('worker', request())
        childTakes(first, 'worker', 'task-1', ['Claimed, never sent.'])
        // Claimed, and the process died before the wake of the parent came back.
        first.store.sessionReceipts.claim(receipt.id)
        first.store.close()

        const second = makeHarness({ dbPath, load: true })
        second.sessions.set('home', { id: 'home', name: 'home', active: true, thinking: false })
        second.sessions.set('worker', { id: 'worker', name: 'worker', active: true, thinking: false })
        // The start-up sweep gave the claim back; the receipt waits like any other.
        expect(second.store.sessionReceipts.get(receipt.id)?.state).toBe('pending')
        beat(second, 'worker', false)
        second.advance(RECEIPT_IDLE_AFTER_READ_MS + 1)
        second.fire()
        await settle()
        expect(second.sent).toHaveLength(1)
        expect(second.sent[0].text).toContain('Claimed, never sent.')
        expect(second.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
        second.store.close()
    })
})

describe('SessionReceiptService and the ledger around it', () => {
    it('registers once per message while the first receipt is being delivered, and durably after it was delivered', async () => {
        let releaseWake: () => void = () => {}
        const h = makeHarness({ wake: () => new Promise<boolean>((resolve) => { releaseWake = () => resolve(true) }) })
        session(h, 'home', { active: false })
        session(h, 'worker')
        const receipt = h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Done.'])
        // The turn ends: the reply is on its way (claimed, waiting for the parent to wake) when the sender retries its registration.
        beat(h, 'worker', true)
        beat(h, 'worker', false)
        await settle()
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivering')
        expect(h.service.register('worker', request()).id).toBe(receipt.id)
        // ... and one retried after the reply went out (the sender never saw the first response).
        releaseWake()
        await settle()
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
        expect(h.service.register('worker', request()).id).toBe(receipt.id)
        expect(h.store.sessionReceipts.listUnsettled()).toEqual([])

        // Even hours later, re-registering the same task still returns the delivered receipt and does not post a second one.
        h.advance(2 * 60 * MINUTE)
        const again = h.service.register('worker', request())
        expect(again.id).toBe(receipt.id)
        expect(again.state).toBe('delivered')
        expect(h.store.sessionReceipts.listUnsettled()).toEqual([])
    })

    it('moves the receipts of a merged-away session to the surviving one, so its turn end still reports', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        const receipt = h.service.register('worker', request())
        beat(h, 'worker', true)
        session(h, 'worker-2', { thinking: true })
        // Both halves of a merge: the session cache moves the rows, the service moves what it watches.
        h.store.sessionReceipts.transfer('worker', 'worker-2')
        h.service.followMergedSession('worker', 'worker-2')
        expect(h.service.watchedChildrenOf('home')).toEqual(['worker-2'])

        h.store.messages.addMessage('worker-2', { role: 'user', content: { type: 'text', text: 'the task' } }, 'task-1')
        h.store.messages.markMessagesInvoked('worker-2', ['task-1'], 500)
        h.store.messages.addMessage('worker-2', { role: 'agent', content: { type: 'text', text: 'Done under my new id.' } })
        // The turn it was on when merged ends under the new id.
        beat(h, 'worker-2', true)
        beat(h, 'worker-2', false)
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('Done under my new id.')
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
    })

    it('recognises the end of a turn that is reported under the new id right after a merge', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        beat(h, 'worker', true)
        // The merge: rows move, the transcript is copied to the survivor, and the service is told.
        h.store.sessionReceipts.transfer('worker', 'worker-2')
        h.service.followMergedSession('worker', 'worker-2')
        session(h, 'worker-2', { thinking: true })
        childTakes(h, 'worker-2', 'task-1', ['Done under my new id.'])

        // The turn ends, and the first heartbeat after the merge already says so.
        beat(h, 'worker-2', false)
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('Done under my new id.')
    })

    it('fails what waited on a deleted session, and what the deleted session was waiting on', () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        session(h, 'worker-2')
        const asChild = h.service.register('worker', request())
        const asParent = h.service.register('worker-2', request('home'))
        h.service.forgetSession('worker')
        h.service.forgetSession('home')
        expect(h.store.sessionReceipts.get(asChild.id)?.state).toBe('failed')
        expect(h.store.sessionReceipts.get(asParent.id)?.state).toBe('failed')
        expect(h.pendingTimers()).toEqual([])
        expect(h.service.watchedChildrenOf('home')).toEqual([])
    })

    it('leaves a delivery that is on its way out alone, so the record says it went', async () => {
        let releaseWake: () => void = () => {}
        const h = makeHarness({ wake: () => new Promise<boolean>((resolve) => { releaseWake = () => resolve(true) }) })
        session(h, 'home', { active: false })
        session(h, 'worker')
        const receipt = h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Last words.'])
        beat(h, 'worker', true)
        // The worker's session is archived: its end is reported, the delivery is claimed…
        h.sessions.set('worker', { id: 'worker', name: 'worker', active: false, thinking: false })
        h.service.onSessionEnded('worker')
        await settle()
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivering')
        // …and the hub then forgets the session.
        h.service.forgetSession('worker')
        releaseWake()
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
    })

    it('forgets what it heard about a session once nothing waits on it', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Done.'])
        beat(h, 'worker', true)
        beat(h, 'worker', false)
        await settle()
        expect(h.service.watchedChildrenOf('home')).toEqual([])
        // A later heartbeat of that session is of no interest and costs nothing.
        expect(() => h.service.observe('worker', { thinking: false, active: false })).not.toThrow()
    })
})

describe('computeSessionReceiptOutcome', () => {
    it('is null until the child takes the message', () => {
        const h = makeHarness()
        session(h, 'worker')
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'the task' } }, 'task-1')
        expect(computeSessionReceiptOutcome(h.store, { childSessionId: 'worker', taskLocalId: 'task-1', childActive: true })).toBeNull()
        expect(computeSessionReceiptOutcome(h.store, { childSessionId: 'worker', taskLocalId: 'task-1', childActive: false })).toBeNull()
        expect(computeSessionReceiptOutcome(h.store, { childSessionId: 'worker', taskLocalId: 'never-sent', childActive: true })).toEqual({ type: 'canceled' })
    })

    it('ignores tool output and reasoning rows, and empty text', () => {
        const h = makeHarness()
        session(h, 'worker')
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'the task' } }, 'task-1', null, 1)
        h.store.messages.markMessagesInvoked('worker', ['task-1'], 1)
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: '   ' } }, undefined, null, 3)
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'tool_call', data: { name: 'Bash' } } }, undefined, null, 2)
        expect(computeSessionReceiptOutcome(h.store, { childSessionId: 'worker', taskLocalId: 'task-1', childActive: true })).toEqual({ type: 'no-reply' })
        expect(computeSessionReceiptOutcome(h.store, { childSessionId: 'worker', taskLocalId: 'task-1', childActive: false })).toEqual({
            type: 'died',
            reason: 'it stopped before replying'
        })
    })

    it('never attributes a preceding turn’s answer to a task queued before that answer landed', () => {
        const h = makeHarness()
        session(h, 'worker')
        // Turn A starts, then task B is queued (gets a lower seq than turn A's final answer).
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'turn A' } }, 'task-a', null, 100)
        h.store.messages.markMessagesInvoked('worker', ['task-a'], 100)
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'task B' } }, 'task-b', null, 120)
        // Turn A finishes and writes its answer at t=150 (seq > task-b's seq).
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'answer from turn A' } }, undefined, null, 150)
        // Worker now consumes task B at t=200 and ends without replying.
        h.store.messages.markMessagesInvoked('worker', ['task-b'], 200)
        expect(computeSessionReceiptOutcome(h.store, { childSessionId: 'worker', taskLocalId: 'task-b', childActive: true }))
            .toEqual({ type: 'no-reply' })

        // Once task B writes its own answer at t=250, that answer is returned.
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'answer from task B' } }, undefined, null, 250)
        expect(computeSessionReceiptOutcome(h.store, { childSessionId: 'worker', taskLocalId: 'task-b', childActive: true }))
            .toEqual({ type: 'replied', text: 'answer from task B' })
    })
})

describe('SessionReceiptService: review regressions', () => {
    it('delivers an already-settled reply after a hub restart even while the worker is busy on a later task', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'hapi-receipt-restart-'))
        const dbPath = join(dir, 'hub.db')
        try {
            const first = makeHarness({ dbPath, wake: () => false })
            session(first, 'home', { active: false })
            session(first, 'worker')
            const receipt = first.service.register('worker', request())
            childTakes(first, 'worker', 'task-1', ['Finished task 1.'])
            beat(first, 'worker', true)
            beat(first, 'worker', false)
            await settle()
            expect(first.sent).toEqual([])
            expect(first.store.sessionReceipts.get(receipt.id)?.outcome).toEqual({ type: 'replied', text: 'Finished task 1.' })
            first.service.dispose()
            first.store.close()

            // Hub restarts. Worker is already thinking on a new task; parent's machine is back online.
            const second = makeHarness({ dbPath, load: true, wake: () => true })
            second.sessions.set('home', { id: 'home', name: 'home', active: false, thinking: false })
            second.sessions.set('worker', { id: 'worker', name: 'worker', active: true, thinking: true })
            beat(second, 'worker', true)
            second.fire()
            await settle()
            expect(second.sent).toHaveLength(1)
            expect(second.sent[0].text).toContain('Finished task 1.')
            expect(second.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
            second.service.dispose()
            second.store.close()
        } finally {
            rmSync(dir, { recursive: true, force: true })
        }
    })

    it('starts a fresh idle interval when a block clears instead of counting blocked time as idle', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Waiting for permission.'])

        // Blocked for longer than the idle threshold.
        beat(h, 'worker', false, true, { blocked: true })
        await settle()
        h.advance(RECEIPT_IDLE_AFTER_READ_MS + MINUTE)
        h.fire()
        await settle()
        expect(h.sent).toEqual([])

        // Block clears briefly before the next thinking heartbeat: must NOT immediately settle.
        beat(h, 'worker', false, true, { blocked: false })
        await settle()
        expect(h.sent).toEqual([])

        // Only after a full fresh idle window does it settle if no turn resumes.
        h.advance(RECEIPT_IDLE_AFTER_READ_MS - 1_000)
        h.fire()
        await settle()
        expect(h.sent).toEqual([])
        h.advance(2_000)
        h.fire()
        await settle()
        expect(h.sent).toHaveLength(1)
    })

    it('clears the away clock when a worker returns mid-turn, so a second disconnect gets a full grace period', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', ['Working...'])

        // First disconnect starts the away clock.
        h.sessions.set('worker', { id: 'worker', name: 'worker', active: false, thinking: false })
        h.service.onExpired('worker')
        await settle()
        expect(h.sent).toEqual([])

        // Worker reconnects mid-turn (thinking: true) 5 minutes later.
        h.advance(5 * MINUTE)
        beat(h, 'worker', true, true)
        await settle()
        expect(h.sent).toEqual([])

        // Worker disconnects a second time 30 minutes after the FIRST disconnect: must NOT expire immediately.
        h.advance(RECEIPT_AWAY_GRACE_MS)
        h.sessions.set('worker', { id: 'worker', name: 'worker', active: false, thinking: false })
        h.service.onExpired('worker')
        await settle()
        expect(h.sent).toEqual([])

        // Only after a full grace period from the SECOND disconnect does it settle.
        h.advance(RECEIPT_AWAY_GRACE_MS - MINUTE)
        h.fire()
        await settle()
        expect(h.sent).toEqual([])
        h.advance(2 * MINUTE)
        h.fire()
        await settle()
        expect(h.sent).toHaveLength(1)
    })
})

/** A Claude-shaped assistant row, as the CLI relays it. */
function claudeAssistantRow(text: string) {
    return { role: 'agent', content: { type: 'output', data: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] } } }, meta: { sentFrom: 'cli' } }
}

/** What the Claude CLI relays when the SDK echoes a prompt the hub delivered (it runs with `--replay-user-messages`). */
function claudePromptEcho(text: string) {
    return { role: 'user', content: { type: 'text', text }, meta: { sentFrom: 'cli', isTranscriptEcho: true } }
}

describe('computeSessionReceiptOutcome: the reply as written', () => {
    const report = '**Result**\n\n- fixed `parse`\n- added a test\n\n```ts\nparse(1)\n```'

    it.each([
        ['Claude', claudeAssistantRow(report)],
        ['Codex', { role: 'agent', content: { type: 'codex', data: { type: 'message', message: report } } }]
    ])('keeps the line breaks and Markdown of a %s reply', (_agent, row) => {
        const h = makeHarness()
        session(h, 'worker')
        childTakes(h, 'worker', 'task-1', [])
        h.store.messages.addMessage('worker', row, undefined, null, 600)
        expect(computeSessionReceiptOutcome(h.store, { childSessionId: 'worker', taskLocalId: 'task-1', childActive: true }))
            .toEqual({ type: 'replied', text: report })
    })

    it('leaves out the prompt of a delegated task that Claude repeats as text', () => {
        const h = makeHarness()
        session(h, 'worker')
        childTakes(h, 'worker', 'task-1', [])
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'output', data: { type: 'assistant', message: { content: [
            { type: 'text', text: '**Delegating** the search.' },
            { type: 'text', text: 'Search the repo for foo.' },
            { type: 'tool_use', name: 'Task', input: { prompt: 'Search the repo for foo.' } }
        ] } } } }, undefined, null, 600)
        expect(computeSessionReceiptOutcome(h.store, { childSessionId: 'worker', taskLocalId: 'task-1', childActive: true }))
            .toEqual({ type: 'replied', text: '**Delegating** the search.' })
    })

    it.each([
        // What a hub from before replies were quoted as written recorded: no formatting.
        [report, { text: 'Result fixed parse added a test parse(1)' }, 1],
        ['`# Done`', { text: '# Done' }, 1],
        ['*Done*', { text: '**Done**', settledAt: 1 }, 1],
        ['`# Done`', { text: '# Done', settledAt: 1 }, 1],
        ['**Done**, and pushed', { text: '**Done**', settledAt: 1 }, 2]
    ])('follows up on %j after recording %j only if more than the formatting changed', async (written, recorded, messages) => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        const receipt = h.service.register('worker', request())
        childTakes(h, 'worker', 'task-1', [written])
        h.service.onTurnEndMarker('worker')
        await settle()
        const db = (h.store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db
        db.prepare('UPDATE session_receipts SET outcome_json = ? WHERE id = ?').run(JSON.stringify({ type: 'replied', ...recorded }), receipt.id)
        h.service.onTurnEndMarker('worker')
        await settle()
        expect(h.sent).toHaveLength(messages)
    })

    it('keeps the indentation of a reply that opens with a code block', () => {
        const h = makeHarness()
        session(h, 'worker')
        childTakes(h, 'worker', 'task-1', ['\n    const a = 1\n    const b = 2\n\nThat is all.\n'])
        expect(computeSessionReceiptOutcome(h.store, { childSessionId: 'worker', taskLocalId: 'task-1', childActive: true }))
            .toEqual({ type: 'replied', text: '    const a = 1\n    const b = 2\n\nThat is all.' })
    })
})

describe('computeSessionReceiptOutcome: a Claude worker', () => {
    function outcome(transcript: unknown[]) {
        const h = makeHarness()
        session(h, 'worker')
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'the task' } }, 'task-1', null, 1_000)
        h.store.messages.markMessagesInvoked('worker', ['task-1'], 1_050)
        // Stamped as the hub stamps them: an echo when it arrives, everything else at its own time.
        transcript.forEach((row, index) => h.store.messages.addMessage('worker', row, undefined, null, 1_100 + index))
        return computeSessionReceiptOutcome(h.store, { childSessionId: 'worker', taskLocalId: 'task-1', childActive: true })
    }

    // Claude replays the prompt as a user row right after the task. Taken for a later prompt, it ended every turn
    // before the first word of the answer.
    it("replays the prompt as a user row right after the task: that is not a later prompt, and the reply after it is found", () => {
        expect(outcome([claudePromptEcho('the task'), claudeAssistantRow('Fixed: the off-by-one in parse.')]))
            .toEqual({ type: 'replied', text: 'Fixed: the off-by-one in parse.' })
    })

    it('the same with tool calls before the final answer', () => {
        const toolCall = { role: 'agent', content: { type: 'output', data: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] } } }, meta: { sentFrom: 'cli' } }
        const toolResult = { role: 'agent', content: { type: 'output', data: { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'file body' }] } } }, meta: { sentFrom: 'cli' } }
        expect(outcome([claudePromptEcho('the task'), claudeAssistantRow('Let me look.'), toolCall, toolResult, claudeAssistantRow('Done: fixed.')]))
            .toEqual({ type: 'replied', text: 'Done: fixed.' })
    })

    it('and a prompt the worker took after that turn is not part of it, though no ready marker came between', () => {
        const laterPrompt = { role: 'user', content: { type: 'text', text: 'and also this' }, meta: { sentFrom: 'cli' } }
        expect(outcome([claudePromptEcho('the task'), claudeAssistantRow('First answer.'), claudeTurnDuration, laterPrompt, claudeAssistantRow('Second answer.')]))
            .toEqual({ type: 'replied', text: 'First answer.' })
    })
})

describe('SessionReceiptService: quiet since the take, and a child merged mid-delivery', () => {
    it('a worker that was already idle when it took the message, and never showed work, is reported once it has been quiet since the take', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker')
        // The message is queued while the worker is still on an earlier turn.
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'the task' } }, 'task-1', null, h.now())
        h.service.register('worker', request())
        beat(h, 'worker', true)
        beat(h, 'worker', false)
        await settle()
        expect(h.sent).toEqual([])

        // That turn over, the worker takes the message a second later, answers without ever reporting a turn, and stays idle.
        h.advance(1_000)
        const takenAt = h.now()
        h.store.messages.markMessagesInvoked('worker', ['task-1'], takenAt)
        h.store.messages.addMessage('worker', { role: 'agent', content: { type: 'text', text: 'Finished quietly.' } }, undefined, null, takenAt + 500)
        // Not yet: the quiet period runs from the take, and one second of it is still ahead.
        h.advance(RECEIPT_IDLE_AFTER_READ_MS - 1_000)
        h.fire()
        await settle()
        expect(h.sent).toEqual([])
        // The next look is set for the moment the quiet period is over, not for the next slow re-check.
        expect(h.pendingTimers()).toEqual([1_000])
        h.advance(2_000)
        h.fire()
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('Finished quietly.')
    })

    it('a worker merged into another while its reply is on its way: the link names the survivor, and nothing is left waiting', async () => {
        let releaseWake: (ok: boolean) => void = () => {}
        const h = makeHarness({ wake: () => new Promise<boolean>((resolve) => { releaseWake = resolve }) })
        session(h, 'home', { active: false })
        session(h, 'worker-old')
        childTakes(h, 'worker-old', 'task-1', ['Done.'])
        const receipt = h.service.register('worker-old', request())
        beat(h, 'worker-old', true)
        beat(h, 'worker-old', false)
        await settle()
        expect(h.wakes).toEqual(['home'])

        // Merged while the wake is in flight.
        session(h, 'worker-new')
        h.store.sessionReceipts.transfer('worker-old', 'worker-new')
        h.service.followMergedSession('worker-old', 'worker-new')

        h.sessions.get('home')!.active = true
        releaseWake(true)
        await settle()

        expect(h.sent).toHaveLength(1)
        expect(h.sent[0].text).toContain('/sessions/worker-new')
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
        const watched = (h.service as unknown as { watched: Map<string, Set<string>> }).watched
        expect([...watched.keys()]).toEqual([])
    })
})

describe('SessionReceiptService: several messages answered by one turn', () => {
    const task = (n: number, parentSessionId = 'home'): RegisterSessionReceiptRequest => ({ parentSessionId, taskLocalId: `task-${n}`, kind: 'turn_end' })

    /** The task, then a correction and a note steered into the same turn; the parent asked for a reply to the first two. */
    function steeredTurn(h: Harness, flavor: string): string[] {
        session(h, 'worker', { flavor })
        const ids = [h.service.register('worker', task(1)).id, h.service.register('worker', task(2)).id]
        beat(h, 'worker', true)
        childTakes(h, 'worker', 'task-1', ['Looking into it.'], 500)
        childTakes(h, 'worker', 'task-2', ['Halfway there.'], 600, true)
        childTakes(h, 'worker', 'a-note', ['All done.'], 700, true)
        return ids
    }

    function endTurn(h: Harness, at: number): void {
        beat(h, 'worker', false)
        h.store.messages.addMessage('worker', readyRow, undefined, null, at)
        h.service.onTurnEndMarker('worker')
    }

    it.each(['codex', 'claude', 'grok'])('%s: posts one message with the reply the turn ended on, not the progress before each steered message', async (flavor) => {
        const h = makeHarness()
        session(h, 'home')
        const ids = steeredTurn(h, flavor)
        endTurn(h, 710)
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(quotes(h.sent[0].text)).toEqual(['All done.'])
        expect(h.sent[0].text).toContain('This covers 2 messages you sent it.')
        expect(ids.map((id) => h.store.sessionReceipts.get(id)?.state)).toEqual(['delivered', 'delivered'])
        expect(h.pendingTimers()).toEqual([])
        expect(h.service.watchedChildrenOf('home')).toEqual([])
    })

    it.each([
        ['it started a turn of its own', 0, 'First answer.'],
        ['it was steered in', 1, 'Second answer.'],
        ['nothing was reported on it', null, 'Second answer.']
    ])('Codex, no turn end recorded between two messages and %s', async (_case, joinedTurn, reply) => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker', { flavor: 'codex' })
        h.service.register('worker', task(1))
        beat(h, 'worker', true)
        childTakes(h, 'worker', 'task-1', ['First answer.'], 500)
        childTakes(h, 'worker', 'a-note', ['Second answer.'], 600)
        const db = (h.store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db
        db.prepare("UPDATE messages SET joined_turn = ? WHERE local_id = 'a-note'").run(joinedTurn)
        endTurn(h, 610)
        await settle()
        expect(quotes(h.sent[0].text)).toEqual([reply])
    })

    it('quotes each answer when queued messages ran as turns of their own before the worker went idle', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker', { flavor: 'claude' })
        h.service.register('worker', task(1))
        h.service.register('worker', task(2))
        beat(h, 'worker', true)
        childTakes(h, 'worker', 'task-1', ['First answer.'], 500)
        h.store.messages.addMessage('worker', claudeTurnDuration, undefined, null, 510)
        childTakes(h, 'worker', 'task-2', ['Second answer.'], 600)
        h.store.messages.addMessage('worker', claudeTurnDuration, undefined, null, 610)
        endTurn(h, 611)
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(quotes(h.sent[0].text)).toEqual(['First answer.', 'Second answer.'])
    })

    it('leaves out a message the worker has not taken yet, and answers each parent separately', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'elsewhere')
        session(h, 'worker', { flavor: 'codex' })
        h.service.register('worker', task(1))
        const queued = h.service.register('worker', task(2))
        h.service.register('worker', task(1, 'elsewhere'))
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'later' } }, 'task-2')
        beat(h, 'worker', true)
        childTakes(h, 'worker', 'task-1', ['Done.'], 500)
        endTurn(h, 510)
        await settle()
        expect(h.sent.map((m) => m.sessionId).sort()).toEqual(['elsewhere', 'home'])
        expect(h.sent.every((m) => !m.text.includes('This covers'))).toBe(true)
        expect(h.store.sessionReceipts.get(queued.id)?.state).toBe('pending')
    })

    it('stays one message when the parent has to be woken and the first attempts fail', async () => {
        let online = false
        const h = makeHarness({ wake: () => online })
        session(h, 'home', { active: false })
        const ids = steeredTurn(h, 'codex')
        endTurn(h, 710)
        await settle()
        expect(h.wakes).toEqual(['home'])
        expect(ids.map((id) => h.store.sessionReceipts.get(id)?.state)).toEqual(['pending', 'pending'])
        online = true
        h.fire()
        await settle()
        h.fire()
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(ids.map((id) => h.store.sessionReceipts.get(id)?.state)).toEqual(['delivered', 'delivered'])
        expect(h.pendingTimers()).toEqual([])
    })

    it('sends one follow-up when the worker resumes on its own, and none for a later prompt with no turn end before it', async () => {
        const h = makeHarness()
        session(h, 'home')
        steeredTurn(h, 'codex')
        endTurn(h, 710)
        await settle()
        says(h, 'worker', 'The background job passed too.', 800)
        endTurn(h, 810)
        await settle()
        expect(h.sent).toHaveLength(2)
        expect(quotes(h.sent[1].text)).toEqual(['The background job passed too.'])

        // Two receipts, one reply, still one message when the first send of it fails.
        const deps = (h.service as unknown as { deps: { sendMessage: (...args: unknown[]) => Promise<void> } }).deps
        const send = deps.sendMessage
        deps.sendMessage = async () => { throw new Error('history action in progress') }
        says(h, 'worker', 'And deployed.', 900)
        endTurn(h, 910)
        await settle()
        deps.sendMessage = send
        h.fire()
        await settle()
        expect(h.sent).toHaveLength(3)
        expect(h.pendingTimers()).toEqual([])
    })

    it('a prompt taken after the receipt went out is not part of its turn, even with no turn end recorded', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker', { flavor: 'claude' })
        h.service.register('worker', task(1))
        beat(h, 'worker', true)
        childTakes(h, 'worker', 'task-1', ['Stopped halfway.'], 500)
        // Aborted: it goes idle without the row that ends a turn.
        beat(h, 'worker', false)
        await settle()
        expect(h.sent).toHaveLength(1)
        childTakes(h, 'worker', 'from-someone-else', ['Something unrelated.'], h.now() + 10)
        endTurn(h, h.now() + 20)
        await settle()
        expect(h.sent).toHaveLength(1)
    })

    it('a prompt from someone else that runs while the parent is still being woken is not a follow-up', async () => {
        let finishWake: (ok: boolean) => void = () => {}
        const h = makeHarness({ wake: () => new Promise<boolean>((resolve) => { finishWake = resolve }) })
        session(h, 'home', { active: false })
        session(h, 'worker', { flavor: 'claude' })
        const receipt = h.service.register('worker', task(1))
        beat(h, 'worker', true)
        childTakes(h, 'worker', 'task-1', ['Stopped halfway.'], 500)
        // Aborted: it goes idle without the row that ends a turn, and the receipt settles.
        beat(h, 'worker', false)
        await settle()
        h.advance(1_000)
        beat(h, 'worker', true)
        childTakes(h, 'worker', 'from-someone-else', ['Something unrelated.'], h.now())
        endTurn(h, h.now() + 10)
        await settle()
        h.sessions.set('home', { ...h.sessions.get('home')!, active: true })
        h.advance(1_000)
        finishWake(true)
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(quotes(h.sent[0].text)).toEqual(['Stopped halfway.'])
        // Nor is it taken for one lost to a restart.
        expect(h.store.sessionReceipts.get(receipt.id)?.state).toBe('delivered')
        h.service.sweep()
        await settle()
        expect(h.sent).toHaveLength(1)
    })

    it('a queued prompt taken in the same millisecond the previous turn ended starts a turn of its own', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker', { flavor: 'claude' })
        h.service.register('worker', task(1))
        h.service.register('worker', task(2))
        beat(h, 'worker', true)
        childTakes(h, 'worker', 'task-1', ['Working.'], 500)
        // Queued before the first turn's last rows, so it has a lower seq than they do.
        h.store.messages.addMessage('worker', { role: 'user', content: { type: 'text', text: 'second' } }, 'task-2', null, 505)
        says(h, 'worker', 'First answer.', 510)
        h.store.messages.addMessage('worker', claudeTurnDuration, undefined, null, 510)
        h.store.messages.markMessagesInvoked('worker', ['task-2'], 510)
        // Steered into the second turn: the first turn's end at that same moment is not the second one's.
        says(h, 'worker', 'Halfway.', 600)
        childTakes(h, 'worker', 'a-note', ['Second answer.'], 700, true)
        h.store.messages.addMessage('worker', claudeTurnDuration, undefined, null, 710)
        endTurn(h, 711)
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(quotes(h.sent[0].text)).toEqual(['First answer.', 'Second answer.'])
    })

    it('orders replies by when the worker took the messages, not by when the receipts were registered', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker', { flavor: 'codex' })
        h.service.register('worker', task(2))
        h.advance(5)
        h.service.register('worker', task(1))
        beat(h, 'worker', true)
        childTakes(h, 'worker', 'task-1', ['First answer.'], 500)
        h.store.messages.addMessage('worker', readyRow, undefined, null, 510)
        childTakes(h, 'worker', 'task-2', ['Second answer.'], 600)
        endTurn(h, 610)
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(quotes(h.sent[0].text)).toEqual(['First answer.', 'Second answer.'])
    })

    it.each([
        // Claude writes no turn_duration when a permission is denied or the user stops it, and an agent like Grok
        // posts nothing between queued turns.
        ['claude', ['Halfway.'], ['Halfway.']],
        ['grok', ['First answer.'], ['First answer.']],
        ['grok', [], []]
    ])("%s: a queued message from someone else starts its own turn, though no turn end was reported: %j", async (flavor, said, quoted) => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker', { flavor })
        beat(h, 'worker', true)
        childTakes(h, 'worker', 'task-1', said, 500)
        childTakes(h, 'worker', 'from-someone-else', ['Answer to someone else.'], 600)
        h.service.register('worker', task(1))
        endTurn(h, 610)
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(quotes(h.sent[0].text)).toEqual(quoted)
    })

    it("does not give one caller another's answer when the runner's clock is behind the hub's", async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker', { flavor: 'claude' })
        beat(h, 'worker', true)
        childTakes(h, 'worker', 'task-1', [], 5_000)
        // Said at 5.5s by the hub's clock; the runner's, four seconds behind, puts it before the task was taken.
        h.store.messages.addMessage('worker', claudeAssistantRow('First answer.'), undefined, null, 1_490, 5_490)
        h.store.messages.addMessage('worker', claudeTurnDuration, undefined, null, 1_500, 5_500)
        childTakes(h, 'worker', 'from-someone-else', ['Answer to someone else.'], 5_500)
        h.service.register('worker', task(1))
        endTurn(h, 5_600)
        await settle()
        expect(h.sent).toHaveLength(1)
        // Its own answer sorts before the task and is not found; saying so is the honest outcome.
        expect(h.sent[0].text).toContain('stopped without replying')
    })

    it('a steered message answered in the millisecond it was taken and the turn ended gets that answer', async () => {
        const h = makeHarness()
        session(h, 'home')
        session(h, 'worker', { flavor: 'codex' })
        beat(h, 'worker', true)
        childTakes(h, 'worker', 'from-someone-else', ['Progress.'], 500)
        h.service.register('worker', task(1))
        childTakes(h, 'worker', 'task-1', [], 600, true)
        says(h, 'worker', 'All done.', 600)
        endTurn(h, 600)
        await settle()
        expect(h.sent).toHaveLength(1)
        expect(quotes(h.sent[0].text)).toEqual(['All done.'])
    })

    describe('across a hub restart', () => {
        const dirs: string[] = []
        const dbPathIn = (): string => {
            const dir = mkdtempSync(join(tmpdir(), 'hapi-receipts-merged-'))
            dirs.push(dir)
            return join(dir, 'hapi.db')
        }
        afterEach(() => {
            for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true })
        })

        for (const stored of [true, false]) {
            it(`the hub dies while sending, the message ${stored ? 'already' : 'not yet'} stored: the parent gets it once`, async () => {
                const dbPath = dbPathIn()
                const first = makeHarness({ dbPath })
                session(first, 'home')
                const deps = (first.service as unknown as { deps: { sendMessage: (...args: unknown[]) => Promise<void> } }).deps
                const send = deps.sendMessage
                deps.sendMessage = async (...args: unknown[]) => {
                    if (stored) await send(...args)
                    await new Promise<void>(() => {})
                }
                const ids = steeredTurn(first, 'codex')
                endTurn(first, 710)
                await settle()
                expect(ids.map((id) => first.store.sessionReceipts.get(id)?.state)).toEqual(['delivering', 'delivering'])
                first.service.dispose()
                first.store.close()

                const second = makeHarness({ dbPath, load: true })
                second.sessions.set('home', { id: 'home', name: 'home', active: true, thinking: false })
                second.sessions.set('worker', { id: 'worker', name: 'worker', flavor: 'codex', active: true, thinking: false })
                second.fire()
                await settle()
                second.fire()
                await settle()
                expect(second.sent).toHaveLength(stored ? 0 : 1)
                expect(ids.map((id) => second.store.sessionReceipts.get(id)?.state)).toEqual(['delivered', 'delivered'])
                second.store.close()
            })
        }

        it('does not replay what a hub from before replies were merged delivered', async () => {
            const h = makeHarness()
            session(h, 'home')
            const ids = steeredTurn(h, 'codex')
            h.store.messages.addMessage('worker', readyRow, undefined, null, 710)
            // As the old hub left them: each delivered with the progress before the next message, and no carrier.
            const db = (h.store as unknown as { db: { prepare(sql: string): { run(...args: unknown[]): unknown } } }).db
            for (const id of ids) {
                db.prepare(`UPDATE session_receipts SET state = 'delivered', delivered_at = ?, outcome_json = ? WHERE id = ?`)
                    .run(h.now(), JSON.stringify({ type: 'replied', text: 'Halfway there.' }), id)
            }
            h.service.sweep()
            h.fire()
            await settle()
            expect(h.sent).toEqual([])
        })
    })
})
