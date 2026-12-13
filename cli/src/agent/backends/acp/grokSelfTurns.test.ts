import { describe, expect, it } from 'vitest'
import type { AcpSdkBackend } from './AcpSdkBackend'
import { watchGrokSelfTurns } from './grokSelfTurns'

function harness(onEnd?: () => Promise<void>) {
    const handlers = new Map<string, (params: unknown) => Promise<unknown>>()
    const backend = {
        registerExtensionRequestHandler: (method: string, handler: (params: unknown) => Promise<unknown>) => {
            handlers.set(method, handler)
        }
    } as unknown as AcpSdkBackend
    const events: string[] = []
    let inFlight = false
    const turns = watchGrokSelfTurns(backend, {
        promptInFlight: () => inFlight,
        onStart: () => { events.push('start') },
        onEnd: async () => {
            await onEnd?.()
            events.push('end')
        }
    })
    const send = (method: string, params: unknown) => handlers.get(method)!(params)
    return {
        events,
        turns,
        setInFlight: (value: boolean) => { inFlight = value },
        queue: (runningPromptId?: string) => send('_x.ai/queue/changed', { sessionId: 's', entries: [], ...(runningPromptId ? { runningPromptId, runningKind: 'prompt' } : {}) }),
        turnCompleted: () => send('_x.ai/session_notification', { sessionId: 's', update: { sessionUpdate: 'turn_completed', prompt_id: 'p' } }),
        notify: (sessionUpdate: string) => send('_x.ai/session_notification', { sessionId: 's', update: { sessionUpdate } })
    }
}

describe('watchGrokSelfTurns', () => {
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

    it('starts the next turn only after the previous end finished', async () => {
        let release: () => void = () => {}
        const h = harness(() => new Promise<void>((resolve) => { release = resolve }))
        await h.queue('remote-turn-1')
        const ending = h.turnCompleted()
        const next = h.queue('remote-turn-2')
        await Promise.resolve()
        expect(h.events).toEqual(['start'])
        release()
        await Promise.all([ending, next])
        expect(h.events).toEqual(['start', 'end', 'start'])
    })
})
