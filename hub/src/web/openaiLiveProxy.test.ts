import { describe, expect, test } from 'bun:test'
import { createOpenAILiveSetup, parseOpenAILiveFrame } from './openaiLiveProxy'

describe('OpenAI Live proxy protocol', () => {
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
