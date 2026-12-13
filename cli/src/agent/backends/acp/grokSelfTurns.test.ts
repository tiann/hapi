import { describe, expect, it } from 'vitest'
import type { AcpSdkBackend } from './AcpSdkBackend'
import { watchGrokSelfTurns } from './grokSelfTurns'

function harness() {
    const handlers = new Map<string, (params: unknown) => Promise<unknown>>()
    const backend = {
        registerExtensionRequestHandler: (method: string, handler: (params: unknown) => Promise<unknown>) => {
            handlers.set(method, handler)
        }
    } as unknown as AcpSdkBackend
    const events: string[] = []
    let inFlight = false
    watchGrokSelfTurns(backend, {
        promptInFlight: () => inFlight,
        onStart: () => { events.push('start') },
        onEnd: () => { events.push('end') }
    })
    const send = (method: string, params: unknown) => handlers.get(method)!(params)
    return {
        events,
        setInFlight: (value: boolean) => { inFlight = value },
        queue: (runningPromptId?: string) => send('_x.ai/queue/changed', { sessionId: 's', entries: [], ...(runningPromptId ? { runningPromptId, runningKind: 'prompt' } : {}) }),
        turnCompleted: () => send('_x.ai/session_notification', { sessionId: 's', update: { sessionUpdate: 'turn_completed', prompt_id: 'p' } }),
        notify: (sessionUpdate: string) => send('_x.ai/session_notification', { sessionId: 's', update: { sessionUpdate } })
    }
}

describe('watchGrokSelfTurns', () => {
    it('reports a turn Grok started by itself, once, as captured from grok-4.7 auto-wake', async () => {
        const h = harness()
        // The HAPI prompt's own turn: not reported.
        h.setInFlight(true)
        await h.queue('578f6469')
        await h.turnCompleted()
        await h.queue()
        h.setInFlight(false)
        expect(h.events).toEqual([])

        // Background task completed → auto-wake.
        await h.queue('remote-turn-f4e2e04d')
        await h.notify('hook_run_started')
        await h.turnCompleted()
        await h.queue()
        expect(h.events).toEqual(['start', 'end'])
    })

    it('leaves the end to a HAPI prompt that arrived during the self-started turn', async () => {
        const h = harness()
        await h.queue('remote-turn-1')
        h.setInFlight(true)
        await h.turnCompleted()
        await h.queue('hapi-prompt')
        expect(h.events).toEqual(['start'])

        // The next self-started turn is reported again.
        h.setInFlight(false)
        await h.queue()
        await h.queue('remote-turn-2')
        await h.queue()
        expect(h.events).toEqual(['start', 'start', 'end'])
    })
})
