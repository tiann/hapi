import type { ServerWebSocket } from 'bun'
import { VOICE_SYSTEM_PROMPT, VOICE_TOOL_DEFINITIONS, buildVoiceLanguageBlock } from '@hapi/protocol/voice'
import { resolveOpenAILiveVoice } from '@hapi/protocol/voicePickerCatalog'

type LiveConnectionData = {
    apiKey: string
    voice?: string | null
    language?: string
    instructions?: string
}

export function createOpenAILiveSetup(data: Omit<LiveConnectionData, 'apiKey'>) {
    const instructions = data.instructions?.trim() || VOICE_SYSTEM_PROMPT + buildVoiceLanguageBlock(data.language)
    return {
        type: 'session.start',
        session: {
            model: 'gpt-live-1.1',
            instructions,
            audio: { format: { type: 'audio/pcm', rate: 24000 }, output: { voice: resolveOpenAILiveVoice(data.voice) } },
            delegation: {
                type: 'responses',
                responses: {
                    model: 'gpt-6-luna',
                    instructions,
                    parallel_tool_calls: false,
                    tools: VOICE_TOOL_DEFINITIONS.map(tool => ({ type: 'function', strict: false, ...tool }))
                }
            }
        }
    }
}

/** Rebuild accepted events so the browser cannot configure models, tools or billing options. */
export function parseOpenAILiveFrame(raw: string) {
    if (raw.length > 65536) return null
    try {
        const frame = JSON.parse(raw)
        switch (frame?.type) {
            case 'session.input_audio.append':
                return typeof frame.audio === 'string' && frame.audio.length <= 32768 && /^[A-Za-z0-9+/]+={0,2}$/.test(frame.audio)
                    ? { type: frame.type, audio: frame.audio } : null
            case 'session.thinking.append':
            case 'session.commentary.append':
                return typeof frame.content === 'string' && frame.content.length <= 1500
                    ? {
                        type: frame.type,
                        content: frame.content,
                        delegation_id: null,
                        ...(typeof frame.event_id === 'string' && frame.event_id.length <= 512 ? { event_id: frame.event_id } : {}),
                    } : null
            case 'response.item.create':
                return frame.item?.type === 'function_call_output' && typeof frame.item.call_id === 'string'
                    && typeof frame.item.output === 'string'
                    ? { type: frame.type, item: { type: 'function_call_output', call_id: frame.item.call_id, output: frame.item.output } }
                    : null
            case 'response.create':
            case 'session.close':
                return { type: frame.type }
            default:
                return null
        }
    } catch {
        return null
    }
}

export function createOpenAILiveProxy() {
    const connections = new WeakMap<ServerWebSocket<unknown>, {
        upstream: WebSocket
        started: boolean
        closing: boolean
        timeout: ReturnType<typeof setTimeout>
    }>()
    return {
        open(client: ServerWebSocket<unknown>) {
            const data = client.data as LiveConnectionData
            const upstream = new WebSocket('wss://api.openai.com/v1/live/sessions', {
                headers: { Authorization: `Bearer ${data.apiKey}` }
            } as unknown as string[])
            const state = {
                upstream,
                started: false,
                closing: false,
                timeout: setTimeout(() => client.close(1011, 'OpenAI Live setup timed out'), 15000)
            }
            connections.set(client, state)
            upstream.onopen = () => upstream.send(JSON.stringify(createOpenAILiveSetup(data)))
            upstream.onmessage = ({ data: raw }) => {
                if (typeof raw !== 'string') return
                try {
                    const event = JSON.parse(raw)
                    if (event.type === 'session.started') {
                        state.started = true
                        clearTimeout(state.timeout)
                    }
                    if (event.type === 'session.closed') {
                        if (client.readyState === 1) client.send(JSON.stringify({ type: event.type, reason: event.reason }))
                        upstream.close()
                    } else if (client.readyState === 1) {
                        client.send(raw)
                    }
                } catch {
                    client.close(1011, 'Invalid OpenAI Live response')
                }
            }
            upstream.onerror = () => client.close(1011, 'OpenAI Live connection failed')
            upstream.onclose = ({ code }) => {
                clearTimeout(state.timeout)
                if (client.readyState === 1) client.close(code === 1000 ? 1000 : 1011, 'OpenAI Live disconnected')
            }
        },
        message(client: ServerWebSocket<unknown>, raw: string | Buffer) {
            const state = connections.get(client)
            if (!state?.started || state.upstream.readyState !== 1 || typeof raw !== 'string') return
            const frame = parseOpenAILiveFrame(raw)
            if (!frame) {
                client.close(1008, 'Unsupported OpenAI Live event')
                return
            }
            if (state.closing) return
            state.closing = frame.type === 'session.close'
            state.upstream.send(JSON.stringify(frame))
        },
        close(client: ServerWebSocket<unknown>) {
            const state = connections.get(client)
            if (!state) return
            connections.delete(client)
            clearTimeout(state.timeout)
            if (state.started && state.upstream.readyState === 1) {
                if (!state.closing) state.upstream.send(JSON.stringify({ type: 'session.close' }))
                state.timeout = setTimeout(() => state.upstream.close(), 2000)
            } else if (state.upstream.readyState < 2) {
                state.upstream.close()
            }
        }
    }
}
