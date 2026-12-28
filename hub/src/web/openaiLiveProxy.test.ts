import { describe, expect, mock, test } from 'bun:test'
import type { ServerWebSocket } from 'bun'
import { createOpenAILiveProxy, createOpenAILiveSetup, parseOpenAILiveClientSetup, parseOpenAILiveFrame } from './openaiLiveProxy'

describe('OpenAI Live proxy protocol', () => {
    test('accepts one bounded client prompt without passing setup overrides to OpenAI', () => {
        const instructions = '界'.repeat(3000)
        const frame = JSON.stringify({ type: 'hapi.openai-live.setup', instructions, model: 'unavailable' })
        expect(parseOpenAILiveClientSetup(frame)).toBe(instructions)
        expect(parseOpenAILiveFrame(frame)).toBeNull()
        expect(parseOpenAILiveClientSetup(JSON.stringify({ type: 'hapi.openai-live.setup', instructions: instructions + 'x' }))).toBeNull()
        expect(parseOpenAILiveClientSetup('{"type":"session.start","instructions":"ignored"}')).toBeNull()
    })

    test('opens the provider only after a valid initialization and forwards the Hub-owned setup', () => {
        const original = globalThis.WebSocket
        const instances: StubUpstream[] = []
        class StubUpstream {
            onopen?: () => void
            readyState = 1
            send = mock((_data: string) => {})
            close = mock(() => {})
            constructor() { instances.push(this) }
        }
        globalThis.WebSocket = StubUpstream as unknown as typeof WebSocket
        const proxy = createOpenAILiveProxy()
        const client = { data: { apiKey: 'test-key' }, readyState: 1, close: mock(() => {}) } as unknown as ServerWebSocket<unknown>
        try {
            proxy.open(client)
            expect(instances).toHaveLength(0)
            const instructions = 'Retain this full prompt. '.repeat(300)
            proxy.message(client, JSON.stringify({ type: 'hapi.openai-live.setup', instructions, model: 'unavailable' }))
            expect(instances).toHaveLength(1)
            const [upstream] = instances
            upstream.onopen?.()
            expect(JSON.parse(upstream.send.mock.calls[0][0])).toEqual(createOpenAILiveSetup({ instructions }))
        } finally {
            proxy.close(client)
            globalThis.WebSocket = original
        }
    })
    test('installs the Hub-owned Live session and Responses tools', () => {
        const setup = createOpenAILiveSetup({ voice: 'invalid', instructions: 'Test instructions' })
        expect(setup.type).toBe('session.start')
        expect(setup.session.model).toBe('gpt-live-1.1')
        expect(setup.session.audio).toEqual({
            format: { type: 'audio/pcm', rate: 24000 },
            output: { voice: 'marin' }
        })
        expect(setup.session.delegation.responses.tools.map(tool => tool.name))
            .toEqual(['messageCodingAgent', 'processPermissionRequest'])
        expect(setup.session.delegation.responses.tools.find(tool => tool.name === 'processPermissionRequest')
            ?.parameters.required).toContain('request_id')
    })

    test('accepts audio and tool output and strips caller-controlled configuration', () => {
        const audio = { type: 'session.input_audio.append', audio: 'AA==' }
        expect(parseOpenAILiveFrame(JSON.stringify(audio))).toEqual(audio)
        expect(parseOpenAILiveFrame(JSON.stringify({
            type: 'response.item.create',
            item: { type: 'function_call_output', call_id: 'call_1', output: 'sent', model: 'other' }
        }))).toEqual({
            type: 'response.item.create',
            item: { type: 'function_call_output', call_id: 'call_1', output: 'sent' }
        })
        expect(parseOpenAILiveFrame('{"type":"response.create","model":"other"}')).toEqual({ type: 'response.create' })
    })

    test('rejects browser setup overrides and oversized audio', () => {
        expect(parseOpenAILiveFrame('{"type":"session.update","session":{"delegation":{}}}')).toBeNull()
        expect(parseOpenAILiveFrame('{"type":"session.start"}')).toBeNull()
        expect(parseOpenAILiveFrame(JSON.stringify({ type: 'session.input_audio.append', audio: 'A'.repeat(33000) }))).toBeNull()
    })
})
