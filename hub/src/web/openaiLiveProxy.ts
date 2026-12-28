import type { ServerWebSocket } from 'bun'
import { DEFAULT_OPENAI_LIVE_MODEL, OPENAI_LIVE_RESPONSES_MODEL, VOICE_SYSTEM_PROMPT, VOICE_TOOL_DEFINITIONS, buildVoiceLanguageBlock } from '@hapi/protocol/voice'
import { resolveOpenAILiveVoice } from '@hapi/protocol/voicePickerCatalog'
import { OPENAI_LIVE_PROMPT_MAX_BYTES } from '@hapi/protocol/voice-personality'

type LiveConnectionData = {
    apiKey: string
    model?: string
    voice?: string | null
    language?: string
    instructions?: string
}

export function createOpenAILiveSetup(data: Omit<LiveConnectionData, 'apiKey'>) {
    const instructions = data.instructions?.trim() || VOICE_SYSTEM_PROMPT + buildVoiceLanguageBlock(data.language)
    return {
        type: 'session.start',
        session: {
            model: data.model ?? DEFAULT_OPENAI_LIVE_MODEL,
            instructions,
            audio: { format: { type: 'audio/pcm', rate: 24000 }, output: { voice: resolveOpenAILiveVoice(data.voice) } },
            delegation: {
                type: 'responses',
                responses: {
                    model: OPENAI_LIVE_RESPONSES_MODEL,
                    instructions,
                    parallel_tool_calls: false,
                    tools: VOICE_TOOL_DEFINITIONS.map(tool => {
                        const common = { type: 'function', strict: false, ...tool }
                        if (tool.name !== 'processPermissionRequest') return common
                        return {
                            ...common,
                            description: 'Apply an explicit user decision to the announced permission request they identified. Ask which request they mean if unsure.',
                            parameters: {
                                ...tool.parameters,
                                required: [...(tool.parameters.required ?? []), 'request_id'],
                                properties: {
                                    ...tool.parameters.properties,
                                    request_id: { type: 'string', description: 'The exact <request_id> of the permission the user approved or denied.' },
                                },
                            },
                        }
                    })
                }
            }
        }
    }
}

/** Rebuild accepted events so the browser cannot change session settings after the Hub starts it. */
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

export function parseOpenAILiveClientSetup(raw: string): string | null {
    if (raw.length > 65536) return null
    try {
        const frame = JSON.parse(raw)
        return frame?.type === 'hapi.openai-live.setup' && typeof frame.instructions === 'string'
            && Buffer.byteLength(frame.instructions) <= OPENAI_LIVE_PROMPT_MAX_BYTES
            ? frame.instructions
            : null
    } catch {
        return null
    }
}

export function createOpenAILiveProxy() {
    type Connection = {
        upstream: WebSocket | null
        started: boolean
        closing: boolean
        timeout: ReturnType<typeof setTimeout>
    }
    const connections = new WeakMap<ServerWebSocket<unknown>, Connection>()

    function connect(client: ServerWebSocket<unknown>, state: Connection, instructions: string): void {
        const { apiKey, model, voice, language } = client.data as LiveConnectionData
        const upstream = new WebSocket('wss://api.openai.com/v1/live/sessions', {
            headers: { Authorization: `Bearer ${apiKey}` }
        } as unknown as string[])
        state.upstream = upstream
        clearTimeout(state.timeout)
        state.timeout = setTimeout(() => client.close(1011, 'OpenAI Live setup timed out'), 15000)
        upstream.onopen = () => upstream.send(JSON.stringify(createOpenAILiveSetup({ model, voice, language, instructions })))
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
    }

    return {
        open(client: ServerWebSocket<unknown>) {
            connections.set(client, {
                upstream: null,
                started: false,
                closing: false,
                timeout: setTimeout(() => client.close(1008, 'Missing OpenAI Live client setup'), 5000)
            })
        },
        message(client: ServerWebSocket<unknown>, raw: string | Buffer) {
            const state = connections.get(client)
            if (!state || state.closing || typeof raw !== 'string') return
            if (!state.upstream) {
                const instructions = parseOpenAILiveClientSetup(raw)
                if (instructions === null) {
                    state.closing = true
                    client.close(1008, 'Invalid OpenAI Live client setup')
                    return
                }
                connect(client, state, instructions)
                return
            }
            if (!state.started || state.upstream.readyState !== 1) return
            const frame = parseOpenAILiveFrame(raw)
            if (!frame) {
                client.close(1008, 'Unsupported OpenAI Live event')
                return
            }
            state.closing = frame.type === 'session.close'
            state.upstream.send(JSON.stringify(frame))
        },
        close(client: ServerWebSocket<unknown>) {
            const state = connections.get(client)
            if (!state) return
            connections.delete(client)
            clearTimeout(state.timeout)
            const upstream = state.upstream
            if (!upstream) return
            if (state.started && upstream.readyState === 1) {
                if (!state.closing) upstream.send(JSON.stringify({ type: 'session.close' }))
                state.timeout = setTimeout(() => upstream.close(), 2000)
            } else if (upstream.readyState < 2) {
                upstream.close()
            }
        }
    }
}
