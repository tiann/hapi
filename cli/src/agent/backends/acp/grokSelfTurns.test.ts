import { describe, expect, it } from 'vitest'
import type { AcpSdkBackend } from './AcpSdkBackend'
import { watchGrokSelfTurns } from './grokSelfTurns'

function harness() {
    const handlers = new Map<string, (params: unknown) => Promise<unknown>>()
    const events: string[] = []
    const calls: string[] = []
    // The backend's update queue: steps run one after another, a held step holds back all later ones.
    let queue: Promise<void> = Promise.resolve()
    let hold: Promise<void> | null = null
    const backend = {
        registerExtensionRequestHandler: (method: string, handler: (params: unknown) => Promise<unknown>) => {
            handlers.set(method, handler)
        },
        openIdleMessageHandler: () => { calls.push('open') },
        flushPendingMessageBuffersInOrder: (after?: () => void) => {
            calls.push('flush')
            const gate = hold
            hold = null
            queue = queue.then(() => gate).then(() => after?.())
            return queue
        }
    } as unknown as AcpSdkBackend
    let inFlight = false
    const turns = watchGrokSelfTurns(backend, {
        promptInFlight: () => inFlight,
        onStart: () => { events.push('start') },
        onMessage: () => {},
        onEnd: () => { events.push('end') }
    })
    const send = (method: string, params: unknown) => handlers.get(method)!(params)
    return {
        events,
        calls,
        turns,
        /** Holds the next queued step, as earlier output still being processed would. */
        holdNext: () => {
            let release: () => void = () => {}
            hold = new Promise<void>((resolve) => { release = resolve })
            return release
        },
        setInFlight: (value: boolean) => { inFlight = value },
        queue: (runningPromptId?: string) => send('_x.ai/queue/changed', { sessionId: 's', entries: [], ...(runningPromptId ? { runningPromptId, runningKind: 'prompt' } : {}) }),
        turnCompleted: () => send('_x.ai/session_notification', { sessionId: 's', update: { sessionUpdate: 'turn_completed', prompt_id: 'p' } }),
        notify: (sessionUpdate: string) => send('_x.ai/session_notification', { sessionId: 's', update: { sessionUpdate } })
    }
}

describe('watchGrokSelfTurns', () => {
    it('opens the message handler on a turn start with no HAPI prompt, so a first wakeup is not dropped', async () => {
        const h = harness()
        await h.queue('remote-turn-1')
        expect(h.calls).toEqual(['open', 'flush'])
        expect(h.events).toEqual(['start'])
    })

    it('still counts a wakeup as running until its final output flush has been handled', async () => {
        const h = harness()
        await h.queue('remote-turn-1')
        const release = h.holdNext()
        const ending = h.turnCompleted()
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(h.turns.running()).toBe(true)
        release()
        await ending
        expect(h.turns.running()).toBe(false)
    })

    it('keeps each wakeup start and end in stream order, even while earlier output is still queued', async () => {
        const h = harness()
        await h.queue('remote-turn-1')
        // Earlier output is still being processed when one read delivers: end of 1, start of 2.
        const release = h.holdNext()
        const ending = h.turnCompleted()
        const next = h.queue('remote-turn-2')
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(h.events).toEqual(['start'])
        release()
        await Promise.all([ending, next])
        expect(h.events).toEqual(['start', 'end', 'start'])
    })

    it('reports a turn Grok started by itself, once, as captured from grok-4.7 auto-wake', async () => {
        const h = harness()
        // The HAPI prompt's own turn: it ends before session/prompt returns, so it is not reported.
        h.setInFlight(true)
        await h.queue('578f6469')
        await h.turnCompleted()
        await h.queue()
        h.setInFlight(false)
        expect(h.events).toEqual([])

        // Background task completed → auto-wake.
        await h.queue('remote-turn-f4e2e04d')
        expect(h.turns.running()).toBe(true)
        await h.notify('hook_run_started')
        await h.turnCompleted()
        await h.queue()
        expect(h.events).toEqual(['start', 'end'])
        expect(h.turns.running()).toBe(false)
    })

    it('leaves the end to a HAPI prompt that arrived during the self-started turn', async () => {
        const h = harness()
        await h.queue('remote-turn-1')
        h.setInFlight(true)
        await h.turnCompleted()
        await h.queue('hapi-prompt')
        await h.turnCompleted()
        h.setInFlight(false)
        expect(h.events).toEqual(['start'])

        await h.queue('remote-turn-2')
        await h.queue()
        expect(h.events).toEqual(['start', 'start', 'end'])
    })

    it('reports the end of a turn that started while the previous prompt was still draining', async () => {
        const h = harness()
        h.setInFlight(true)
        await h.queue('hapi-prompt')
        await h.turnCompleted()
        await h.queue('remote-turn-1')
        h.setInFlight(false)
        expect(h.events).toEqual([])
        expect(h.turns.running()).toBe(true)

        await h.turnCompleted()
        expect(h.events).toEqual(['end'])
    })
})
