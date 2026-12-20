import { useEffect, useMemo } from 'react'
import { resolveOpenAILiveVoice } from '@hapi/protocol/voicePickerCatalog'
import { buildResolvedVoiceSystemPrompt, encodeVoiceSystemPromptForProxy, truncatePromptForProxy } from '@/lib/voicePersonalitySession'
import { deliverVoiceSessionContextAfterConnect, isVoiceProactiveSummaryEnabled } from '@/lib/voiceContextStream'
import { readStoredVoiceSelection } from '@/lib/voicePickerPreferences'
import type { ApiClient } from '@/api/client'
import type { RealtimeVoiceSessionProps } from './RealtimeVoiceSession'
import { registerVoiceSession, resetRealtimeSessionState } from './RealtimeSession'
import { registerSessionStore, realtimeClientTools } from './realtimeClientTools'
import { GeminiAudioPlayer } from './gemini/audioPlayer'
import { GeminiAudioRecorder } from './gemini/audioRecorder'
import type { StatusCallback, VoiceSession, VoiceSessionConfig } from './types'

// A byte budget is a conservative upper bound for the provider's 500-token append limit.
const MAX_APPEND_BYTES = 480
const APPEND_EVENT_PREFIX = 'hapi-voice-context-'

function* liveAppendChunks(text: string): Generator<string> {
    const encoder = new TextEncoder()
    let chunk = ''
    let bytes = 0
    for (const character of text) {
        const size = encoder.encode(character).length
        if (bytes + size > MAX_APPEND_BYTES) {
            yield chunk
            chunk = ''
            bytes = 0
        }
        chunk += character
        bytes += size
    }
    if (chunk) yield chunk
}

type ToolCall = { call_id: string; name: string; arguments: string }
type LiveEvent = {
    type: string
    delta?: string
    delegation_id?: string | null
    error?: { message?: string; code?: string; client_event_id?: string }
    event?: { type: string; response_id?: string; response?: { id: string }; item?: ToolCall & { type: string } }
}

class OpenAILiveSession implements VoiceSession {
    private socket: WebSocket | null = null
    private player: GeminiAudioPlayer | null = null
    private recorder: GeminiAudioRecorder | null = null
    private context: AudioContext | null = null
    private muted = false
    private appendSequence = 0
    onStatusChange?: StatusCallback

    constructor(private readonly api: ApiClient) {}

    setMuted(muted: boolean): void {
        this.muted = muted
        this.recorder?.setMuted(muted)
    }

    private dispose(): void {
        const socket = this.socket
        this.socket = null
        this.recorder?.dispose()
        this.recorder = null
        this.player?.dispose()
        this.player = null
        if (this.context && this.context.state !== 'closed') void this.context.close().catch(() => {})
        this.context = null
        socket?.close()
    }

    private send(event: object, socket = this.socket): void {
        if (socket?.readyState === WebSocket.OPEN && socket === this.socket) socket.send(JSON.stringify(event))
    }

    async startSession(config: VoiceSessionConfig): Promise<void> {
        this.dispose()
        this.onStatusChange?.('connecting')
        const context = new AudioContext({ sampleRate: 24000 })
        this.context = context
        try {
            await context.resume()
            const { wsUrl } = await this.api.fetchOpenAILiveConnection()
            if (this.context !== context) return
            const url = new URL(wsUrl)
            url.searchParams.set('token', this.api.getAuthToken() || '')
            url.searchParams.set('voice', resolveOpenAILiveVoice(config.voiceName ?? readStoredVoiceSelection('openai-live')))
            if (config.language) url.searchParams.set('language', config.language)
            const prompt = buildResolvedVoiceSystemPrompt({ language: config.language, backend: 'openai-live' })
            url.searchParams.set('systemPrompt', encodeVoiceSystemPromptForProxy(truncatePromptForProxy(prompt)))
            const socket = new WebSocket(url)
            this.socket = socket
            await this.connect(socket, context, config)
        } catch (error) {
            if (this.context === context) {
                this.dispose()
                this.onStatusChange?.('error', error instanceof Error ? error.message : 'OpenAI Live unavailable')
            }
            throw error
        }
    }

    private connect(socket: WebSocket, context: AudioContext, config: VoiceSessionConfig): Promise<void> {
        return new Promise((resolve, reject) => {
            let connected = false
            const activeResponseByDelegation = new Map<string | null, string>()
            const calls = new Map<string, Map<string, ToolCall>>()
            const handled = new Set<string>()
            const timeout = setTimeout(() => reject(new Error('OpenAI Live setup timed out')), 20000)

            const fail = (error: Error) => {
                if (this.socket !== socket) return
                this.dispose()
                resetRealtimeSessionState()
                this.onStatusChange?.('error', error.message)
            }

            socket.onmessage = async ({ data }) => {
                if (this.socket !== socket || typeof data !== 'string') return
                try {
                    const event: LiveEvent = JSON.parse(data)
                    if (event.type === 'session.started' && !this.recorder) {
                        const recorder = new GeminiAudioRecorder(24000)
                        this.recorder = recorder
                        this.player = new GeminiAudioPlayer(context)
                        await recorder.start(audio => {
                            // GPT-Live needs continuous input, including while listening muted.
                            const padding = audio.match(/=+$/)?.[0] ?? ''
                            const payload = this.muted ? 'A'.repeat(audio.length - padding.length) + padding : audio
                            this.send({ type: 'session.input_audio.append', audio: payload }, socket)
                        }, error => { if (connected) fail(error) })
                        if (this.socket !== socket) {
                            recorder.dispose()
                            return
                        }
                        recorder.setMuted(this.muted)
                        connected = true
                        clearTimeout(timeout)
                        this.onStatusChange?.('connected')
                        await deliverVoiceSessionContextAfterConnect({
                            initialContext: config.initialContext,
                            streamContextChunks: config.streamContextChunks,
                            sendChunk: chunk => {
                                if (socket === this.socket) this.sendContextualUpdate(chunk)
                            }
                        })
                        if (socket === this.socket) {
                            this.sendTextMessage(isVoiceProactiveSummaryEnabled()
                                ? 'Give a brief spoken summary of the connected coding session.'
                                : 'Greet the user and invite them to speak.')
                        }
                        resolve()
                    } else if (event.type === 'session.output_audio.delta' && event.delta) {
                        this.player?.enqueue(event.delta)
                    } else if (event.type === 'response.event') {
                        const response = event.event
                        const delegationId = event.delegation_id ?? null
                        if (response?.type === 'response.created' && response.response?.id) {
                            activeResponseByDelegation.set(delegationId, response.response.id)
                        }
                        if (response?.type === 'response.output_item.done'
                            && response.item?.type === 'function_call' && !handled.has(response.item.call_id)) {
                            // Completed item events carry the delegation on the envelope.
                            const id = response.response_id ?? activeResponseByDelegation.get(delegationId)
                            if (!id) return
                            const batch = calls.get(id) ?? new Map<string, ToolCall>()
                            batch.set(response.item.call_id, response.item)
                            calls.set(id, batch)
                        }
                        if (response?.type === 'response.completed' && response.response?.id) {
                            const id = response.response.id
                            if (activeResponseByDelegation.get(delegationId) === id) activeResponseByDelegation.delete(delegationId)
                            const batch = [...(calls.get(id)?.values() ?? [])].filter(call => !handled.has(call.call_id))
                            calls.delete(id)
                            if (!batch.length) return
                            for (const call of batch) handled.add(call.call_id)
                            for (const call of batch) {
                                if (socket !== this.socket) return
                                await this.runTool(socket, call)
                            }
                            this.send({ type: 'response.create' }, socket)
                        }
                    } else if (event.type === 'error') {
                        if (event.error?.client_event_id?.startsWith(APPEND_EVENT_PREFIX)) {
                            console.warn('[GPT-Live] Context update rejected', event.error.code)
                            return
                        }
                        throw new Error(event.error?.message || 'OpenAI Live API error')
                    }
                } catch (error) {
                    if (connected) fail(error instanceof Error ? error : new Error('OpenAI Live error'))
                    else {
                        clearTimeout(timeout)
                        reject(error)
                    }
                }
            }

            socket.onerror = () => {
                if (!connected) {
                    clearTimeout(timeout)
                    reject(new Error('OpenAI Live connection failed'))
                }
            }
            socket.onclose = ({ reason, code }) => {
                clearTimeout(timeout)
                if (!connected) reject(new Error(reason || 'OpenAI Live closed during setup'))
                else if (socket === this.socket) {
                    this.dispose()
                    resetRealtimeSessionState()
                    this.onStatusChange?.(code === 1000 ? 'disconnected' : 'error', reason)
                }
            }
        })
    }

    private async runTool(socket: WebSocket, call: ToolCall): Promise<void> {
        let output: unknown
        try {
            const args = JSON.parse(call.arguments)
            if (call.name === 'messageCodingAgent') output = await realtimeClientTools.messageCodingAgent(args)
            else if (call.name === 'processPermissionRequest') output = await realtimeClientTools.processPermissionRequest(args)
            else output = 'Unknown HAPI voice tool'
        } catch {
            output = 'The HAPI voice tool could not complete the request.'
        }
        this.send({
            type: 'response.item.create',
            item: { type: 'function_call_output', call_id: call.call_id, output: typeof output === 'string' ? output : JSON.stringify(output ?? null) }
        }, socket)
    }

    async endSession(): Promise<void> {
        const socket = this.socket
        this.send({ type: 'session.close' }, socket)
        this.dispose()
        resetRealtimeSessionState()
        this.onStatusChange?.('disconnected')
    }

    private appendContext(type: 'session.commentary.append' | 'session.thinking.append', content: string): void {
        if (!content.trim()) return
        this.send({ type, event_id: APPEND_EVENT_PREFIX + ++this.appendSequence, delegation_id: null, content })
    }

    sendTextMessage(message: string): void {
        const { value } = liveAppendChunks(message).next()
        if (value) this.appendContext('session.commentary.append', value)
    }

    sendContextualUpdate(update: string): void {
        for (const chunk of liveAppendChunks(update)) this.appendContext('session.thinking.append', chunk)
    }
}

export function OpenAILiveVoiceSession({
    api, micMuted = false, onStatusChange, onRegistered, getSession, sendMessage, approvePermission, denyPermission
}: RealtimeVoiceSessionProps) {
    const session = useMemo(() => new OpenAILiveSession(api), [api])
    useEffect(() => {
        session.onStatusChange = onStatusChange
    }, [session, onStatusChange])
    useEffect(() => { session.setMuted(micMuted) }, [session, micMuted])
    useEffect(() => {
        if (getSession && sendMessage && approvePermission && denyPermission) {
            registerSessionStore({
                getSession: id => {
                    const session = getSession(id)
                    return session && { agentState: { requests: session.agentState?.requests ?? undefined } }
                },
                sendMessage, approvePermission, denyPermission
            })
        }
    }, [getSession, sendMessage, approvePermission, denyPermission])
    useEffect(() => {
        registerVoiceSession(session)
        onRegistered?.()
        return () => {
            void session.endSession()
            session.onStatusChange = undefined
        }
    }, [session, onRegistered])
    return null
}
