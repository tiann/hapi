import { useEffect, useRef } from 'react'
import { registerVoiceSession, resetRealtimeSessionState } from './RealtimeSession'
import { registerSessionStore } from './realtimeClientTools'
import { fetchGrokToken, fetchQwenToken, type QwenTokenResponse } from '@/api/voice'
import { GeminiAudioRecorder } from './gemini/audioRecorder'
import { GeminiAudioPlayer } from './gemini/audioPlayer'
import { realtimeClientTools } from './realtimeClientTools'
import { resolveGrokVoice, resolveQwenRealtimeVoice } from '@hapi/protocol/voicePickerCatalog'
import {
    buildResolvedVoiceSystemPrompt,
    encodeVoiceSystemPromptForProxy,
    truncatePromptForProxy
} from '@/lib/voicePersonalitySession'
import { deliverVoiceSessionContextAfterConnect, isVoiceProactiveSummaryEnabled } from '@/lib/voiceContextStream'
import { readStoredVoiceSelection } from '@/lib/voicePickerPreferences'
import type { VoiceSession, VoiceSessionConfig, StatusCallback } from './types'
import type { ApiClient } from '@/api/client'
import type { Session } from '@/types/api'

const DEBUG = import.meta.env.DEV

// Qwen and Grok speak the same realtime protocol, and both connect via the Hub proxy
// (browser can't set Authorization header). These are the only differences.
interface RealtimeProvider {
    backend: 'qwen-realtime' | 'grok-voice'
    label: string
    proxyPath: string
    fetchToken: (api: ApiClient) => Promise<QwenTokenResponse>
    resolveVoice: (voiceName?: string | null) => string
    /**
     * Grok: response.create may only be sent when no response is running and every tool call of
     * the turn has its output. Messages that arrive in between are queued.
     */
    oneResponseAtATime: boolean
    /** Grok: most `error` events are recoverable, and a fatal one closes the socket. */
    errorsAreRecoverable: boolean
}

const QWEN: RealtimeProvider = {
    backend: 'qwen-realtime',
    label: 'Qwen',
    proxyPath: '/api/voice/qwen-ws',
    fetchToken: fetchQwenToken,
    resolveVoice: resolveQwenRealtimeVoice,
    oneResponseAtATime: false,
    errorsAreRecoverable: false
}

const GROK: RealtimeProvider = {
    backend: 'grok-voice',
    label: 'Grok',
    proxyPath: '/api/voice/grok-ws',
    fetchToken: fetchGrokToken,
    resolveVoice: resolveGrokVoice,
    oneResponseAtATime: true,
    errorsAreRecoverable: true
}

interface QwenState {
    ws: WebSocket | null
    recorder: GeminiAudioRecorder | null
    player: GeminiAudioPlayer | null
    playbackContext: AudioContext | null
    statusCallback: StatusCallback | null
    apiKey: string | null
    wsBaseUrl: string | null
    micMuted: boolean
    /** Bumped by cleanup(), so a start that was stopped while awaiting knows to give up. */
    attempt: number
    /** Rejects the startSession() call in progress; harmless once it has settled. */
    cancelStart: (() => void) | null
    turn: TurnState
}

/** Where the conversation is, for providers with oneResponseAtATime. */
interface TurnState {
    /** response.create sent, response.created not seen yet. */
    requested: boolean
    /** event_id of the last response.create, which the provider's refusal quotes. */
    requestId: string | null
    /** Between response.created and response.done. */
    active: boolean
    /** The response is over, but its tools are still running. */
    awaitingTools: boolean
    /** The model has its input (tool outputs, or messages) but still has to be asked to respond. */
    responseDue: boolean
    /** A refusal was already retried once without a response in between. */
    retried: boolean
    toolCalls: Promise<void>[]
    queuedMessages: string[]
}

const newTurn = (): TurnState => ({
    requested: false,
    requestId: null,
    active: false,
    awaitingTools: false,
    responseDue: false,
    retried: false,
    toolCalls: [],
    queuedMessages: []
})

const state: QwenState = {
    ws: null,
    recorder: null,
    player: null,
    playbackContext: null,
    statusCallback: null,
    apiKey: null,
    wsBaseUrl: null,
    micMuted: false,
    attempt: 0,
    cancelStart: null,
    turn: newTurn()
}

let eventCounter = 0
function nextEventId(): string {
    return `evt_${++eventCounter}`
}

function cleanup() {
    state.attempt++
    state.turn = newTurn()
    if (state.recorder) {
        state.recorder.dispose()
        state.recorder = null
    }
    if (state.player) {
        state.player.dispose()
        state.player = null
    }
    if (state.playbackContext && state.playbackContext.state !== 'closed') {
        void state.playbackContext.close()
    }
    state.playbackContext = null
    if (state.ws) {
        if (state.ws.readyState === WebSocket.OPEN || state.ws.readyState === WebSocket.CONNECTING) {
            state.ws.close()
        }
        state.ws = null
    }
}

/** Stop on purpose: also settles a start that is still in progress. */
function teardown(): void {
    state.cancelStart?.()
    state.cancelStart = null
    cleanup()
}

function sendEvent(type: string, payload?: Record<string, unknown>): string | null {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return null
    const eventId = nextEventId()
    state.ws.send(JSON.stringify({
        event_id: eventId,
        type,
        ...payload
    }))
    return eventId
}

function sendUserMessage(text: string): void {
    sendEvent('conversation.item.create', {
        item: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text }]
        }
    })
}

/** Ask for the next response that is due, unless one is still in progress. */
function requestNextResponse(): void {
    const { turn } = state
    if (turn.requested || turn.active || turn.awaitingTools) return
    if (!turn.responseDue) {
        if (turn.queuedMessages.length === 0) return
        turn.queuedMessages.splice(0).forEach(sendUserMessage)
    }
    turn.responseDue = false
    turn.requested = true
    turn.requestId = sendEvent('response.create')
}

/**
 * A refused response.create stays due. While another response runs, e.g. because the user spoke
 * first, it is retried when that one is done; otherwise once at once, then with the next message.
 */
function handleRecoverableError(eventId: string | undefined): void {
    const { turn } = state
    if (eventId ? eventId !== turn.requestId : !turn.requested) return
    turn.requested = false
    turn.requestId = null
    turn.responseDue = true
    if (turn.active || turn.retried) return
    turn.retried = true
    requestNextResponse()
}

class RealtimeProxyVoiceSession implements VoiceSession {
    private currentInstructions: string | null = null

    constructor(private api: ApiClient, private provider: RealtimeProvider) {}

    private updateInstructions(update: string): void {
        if (this.currentInstructions === null) return
        this.currentInstructions = `${this.currentInstructions}\n\n${update}`
        // Hub filter allows only instruction-only session.update frames.
        sendEvent('session.update', { session: { instructions: this.currentInstructions } })
    }

    async startSession(config: VoiceSessionConfig): Promise<void> {
        const { provider } = this
        const { label } = provider
        // Mirror the base instructions the hub will send so subsequent updates accumulate correctly.
        // buildResolvedVoiceSystemPrompt returns the user-customised prompt when set; with empty prefs
        // it falls back to VOICE_SYSTEM_PROMPT + buildVoiceLanguageBlock(language) (general language handling).
        this.currentInstructions = buildResolvedVoiceSystemPrompt({
            language: config.language,
            backend: provider.backend
        })
        teardown()
        const attempt = state.attempt
        const assertCurrent = () => {
            if (attempt !== state.attempt) throw new Error('Voice session start was cancelled')
        }
        state.statusCallback?.('connecting')

        // Create playback AudioContext immediately while still inside the user
        // gesture (click/tap). Mobile browsers require this for autoplay policy.
        // Store in state so cleanup() can close it on failure or stop.
        state.playbackContext = new AudioContext({ sampleRate: 24000 })
        await state.playbackContext.resume()
        assertCurrent()

        // Check provider availability (hub no longer sends the raw API key)
        const tokenResp = await provider.fetchToken(this.api)
        assertCurrent()
        if (!tokenResp.allowed) {
            const msg = tokenResp.error ?? `${label} API key not available`
            state.statusCallback?.('error', msg)
            cleanup()
            throw new Error(msg)
        }
        state.apiKey = null // key stays server-side
        state.wsBaseUrl = tokenResp.wsUrl || null

        // Request microphone
        let permissionStream: MediaStream | null = null
        try {
            permissionStream = await navigator.mediaDevices.getUserMedia({ audio: true })
        } catch (error) {
            assertCurrent()
            state.statusCallback?.('error', 'Microphone permission denied')
            cleanup()
            throw error
        } finally {
            permissionStream?.getTracks().forEach((t) => t.stop())
        }
        assertCurrent()

        // Connect via Hub WebSocket proxy (providers require an Authorization header,
        // which browser WebSocket API doesn't support)
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
        const defaultProxyUrl = `${protocol}//${window.location.host}${provider.proxyPath}`
        const proxyUrl = state.wsBaseUrl || defaultProxyUrl
        const authToken = this.api.getAuthToken() || ''
        const separator = proxyUrl.includes('?') ? '&' : '?'
        const langParam = config.language ? `&language=${encodeURIComponent(config.language)}` : ''
        // Voice picker selection is forwarded to the hub so the hub-owned session.update uses it.
        const resolvedVoice = provider.resolveVoice(
            config.voiceName ?? readStoredVoiceSelection(provider.backend)
        )
        const voiceParam = `&voice=${encodeURIComponent(resolvedVoice)}`
        // User's resolved system prompt is forwarded so the hub's session.update applies the override.
        // Truncate before encoding so long prompts are trimmed rather than silently dropped.
        const encodedPrompt = encodeVoiceSystemPromptForProxy(truncatePromptForProxy(this.currentInstructions ?? ''))
        const promptParam = `&systemPrompt=${encodeURIComponent(encodedPrompt)}`
        const wsUrl = `${proxyUrl}${separator}token=${encodeURIComponent(authToken)}${langParam}${voiceParam}${promptParam}`
        const ws = new WebSocket(wsUrl)
        state.ws = ws

        return new Promise<void>((resolve, reject) => {
            let sessionReady = false
            state.cancelStart = () => reject(new Error('Voice session start was cancelled'))

            ws.onopen = () => {
                if (DEBUG) console.log(`[${label}] WebSocket connected`)
            }

            ws.onmessage = async (event) => {
                if (state.ws !== ws) return
                let data: Record<string, unknown>
                try {
                    data = JSON.parse(event.data as string) as Record<string, unknown>
                } catch {
                    if (DEBUG) console.warn(`[${label}] Failed to parse message`)
                    return
                }

                const eventType = data.type as string

                // Session created — hub sends the initial session.update; browser waits for session.updated.
                if (eventType === 'session.created') {
                    if (DEBUG) console.log(`[${label}] Session created (hub owns setup)`)
                    return
                }

                // Session updated - only act on the first one (initial config ack).
                // Subsequent session.update calls (for instruction appends) also
                // echo session.updated — ignore those after setup is complete.
                if (eventType === 'session.updated') {
                    if (sessionReady) return
                    sessionReady = true
                    if (DEBUG) console.log(`[${label}] Session configured`)
                    try {
                        await startAudioCapture(state.playbackContext!, label)
                    } catch (error) {
                        if (state.ws !== ws) return
                        const message = error instanceof Error ? error.message : 'Microphone error'
                        cleanup()
                        state.statusCallback?.('error', message)
                        reject(error instanceof Error ? error : new Error(message))
                        return
                    }
                    if (state.ws !== ws) return
                    state.statusCallback?.('connected')
                    // Notifications are dropped until the start resolves. Grok queues them, so it
                    // can take a permission prompt while the chat history is still streaming.
                    if (provider.oneResponseAtATime) resolve()

                    await deliverVoiceSessionContextAfterConnect({
                        streamContextChunks: config.streamContextChunks,
                        initialContext: config.initialContext,
                        sendChunk: (chunk) => {
                            if (state.ws === ws) this.sendContextualUpdate(chunk)
                        }
                    })

                    if (state.ws !== ws) return
                    const proactive = isVoiceProactiveSummaryEnabled()
                    if (proactive) {
                        this.sendTextMessage(
                            'Based on all session context above, give me a brief spoken summary of what the coding agent has been doing, then wait.'
                        )
                    } else {
                        this.sendTextMessage(
                            '[Greet the user. Say a brief hello and invite them to speak. Do not mention any model name.]'
                        )
                    }

                    resolve()
                    return
                }

                if (eventType === 'response.created') {
                    state.turn.requested = false
                    state.turn.active = true
                    state.turn.retried = false
                    return
                }

                // Audio output streaming
                if (eventType === 'response.audio.delta' || eventType === 'response.output_audio.delta') {
                    const delta = data.delta as string
                    if (delta) {
                        state.player?.enqueue(delta)
                    }
                    return
                }

                // Text transcript (for debug)
                if (eventType === 'response.audio_transcript.delta' && DEBUG) {
                    console.log(`[${label}] Transcript:`, data.delta)
                    return
                }

                // Function call complete
                if (eventType === 'response.function_call_arguments.done') {
                    const callId = data.call_id as string
                    const fnName = data.name as string
                    const argsStr = data.arguments as string

                    if (DEBUG) console.log(`[${label}] Tool call:`, fnName, argsStr)

                    let args: Record<string, unknown> = {}
                    try {
                        const parsed: unknown = JSON.parse(argsStr)
                        if (parsed && typeof parsed === 'object') args = parsed as Record<string, unknown>
                    } catch { /* empty */ }

                    const handler = fnName === 'messageCodingAgent'
                        ? realtimeClientTools.messageCodingAgent
                        : fnName === 'processPermissionRequest'
                        ? realtimeClientTools.processPermissionRequest
                        : null

                    // Execute the tool and send its result back
                    const runTool = async () => {
                        let result: string
                        try {
                            result = handler ? await handler(args) : `error (unknown tool: ${fnName})`
                        } catch (error) {
                            console.error(`[${label}] Tool failed:`, fnName, error)
                            result = `error (tool failed: ${fnName})`
                        }
                        // The user may have stopped or restarted voice while the tool ran.
                        if (state.ws !== ws) return
                        sendEvent('conversation.item.create', {
                            item: {
                                type: 'function_call_output',
                                call_id: callId,
                                output: result
                            }
                        })
                    }
                    if (provider.oneResponseAtATime) {
                        state.turn.toolCalls.push(runTool())
                        return
                    }
                    await runTool()
                    if (state.ws !== ws) return
                    // Trigger model to continue
                    sendEvent('response.create')
                    return
                }

                // VAD: user started speaking - barge-in
                if (eventType === 'input_audio_buffer.speech_started') {
                    if (state.player?.isPlaying()) {
                        state.player.clearQueue()
                    }
                    return
                }

                // Response done
                if (eventType === 'response.done' && provider.oneResponseAtATime) {
                    const { turn } = state
                    turn.active = false
                    if (turn.awaitingTools) return
                    if (turn.toolCalls.length > 0) {
                        turn.awaitingTools = true
                        while (turn.toolCalls.length > 0) await Promise.all(turn.toolCalls.splice(0))
                        if (state.ws !== ws) return
                        turn.awaitingTools = false
                        turn.responseDue = true
                    }
                    requestNextResponse()
                    return
                }

                if (eventType === 'response.done' && DEBUG) {
                    const resp = data.response as Record<string, unknown> | undefined
                    const usage = resp?.usage as Record<string, unknown> | undefined
                    if (usage) console.log(`[${label}] Usage:`, usage)
                    return
                }

                // Error
                if (eventType === 'error') {
                    const err = data.error as { message?: string } | undefined
                    const message = err?.message || 'Realtime session setup failed'
                    console.error(`[${label}] Server error:`, message)
                    if (sessionReady && provider.errorsAreRecoverable) {
                        handleRecoverableError((data.error as { event_id?: string } | undefined)?.event_id)
                        return
                    }
                    state.statusCallback?.('error', message)
                    if (!sessionReady) {
                        reject(new Error(message))
                        ws.close()
                    }
                    return
                }
            }

            ws.onerror = (event) => {
                if (state.ws !== ws) return
                console.error(`[${label}] WebSocket error:`, event)
                if (!sessionReady) {
                    sessionReady = true
                    cleanup()
                    state.statusCallback?.('error', 'WebSocket connection failed')
                    reject(new Error('WebSocket connection failed'))
                }
            }

            ws.onclose = (event) => {
                if (state.ws !== ws) return
                if (DEBUG) console.log(`[${label}] WebSocket closed:`, event.code, event.reason)
                cleanup()
                resetRealtimeSessionState()
                if (!sessionReady) {
                    const message = event.reason || 'WebSocket closed before setup completed'
                    state.statusCallback?.('error', message)
                    reject(new Error(message))
                    return
                }
                // The start may still be delivering history; no-op once it has settled.
                reject(new Error('Voice session closed while starting'))
                state.statusCallback?.('disconnected')
            }
        })
    }

    async endSession(): Promise<void> {
        this.currentInstructions = null
        teardown()
        resetRealtimeSessionState()
        state.statusCallback?.('disconnected')
    }

    sendTextMessage(message: string): void {
        if (this.provider.oneResponseAtATime) {
            state.turn.queuedMessages.push(message)
            requestNextResponse()
            return
        }
        // Qwen Realtime requires a user conversation item before response.create.
        sendUserMessage(message)
        sendEvent('response.create')
    }

    sendContextualUpdate(update: string): void {
        // Append context silently — no response.create, so model doesn't speak yet.
        this.updateInstructions(`[System Context Update] ${update}`)
    }
}

async function startAudioCapture(playbackContext: AudioContext, label: string): Promise<void> {
    state.player = new GeminiAudioPlayer(playbackContext)
    const recorder = new GeminiAudioRecorder()
    state.recorder = recorder

    await recorder.start(
        (base64Pcm) => {
            sendEvent('input_audio_buffer.append', { audio: base64Pcm })
        },
        (error) => {
            if (state.recorder !== recorder) return
            console.error(`[${label}] Audio capture error:`, error)
            state.statusCallback?.('error', 'Microphone error')
        }
    )

    // Stopped while the microphone was opening: cleanup() ran before there was a stream to close.
    if (state.recorder !== recorder) {
        recorder.dispose()
        return
    }

    // Apply mute state after recorder has a stream — safe to call either way
    recorder.setMuted(state.micMuted)
}

// --- React component ---

export interface RealtimeProxySessionProps {
    api: ApiClient
    micMuted?: boolean
    onStatusChange?: StatusCallback
    onRegistered?: () => void
    getSession?: (sessionId: string) => Session | null
    sendMessage?: (sessionId: string, message: string) => void
    approvePermission?: (sessionId: string, requestId: string) => Promise<void>
    denyPermission?: (sessionId: string, requestId: string) => Promise<void>
}

export function QwenVoiceSession(props: RealtimeProxySessionProps) {
    return <RealtimeProxySession {...props} provider={QWEN} />
}

export function GrokVoiceSession(props: RealtimeProxySessionProps) {
    return <RealtimeProxySession {...props} provider={GROK} />
}

function RealtimeProxySession({
    api,
    provider,
    micMuted = false,
    onStatusChange,
    onRegistered,
    getSession,
    sendMessage,
    approvePermission,
    denyPermission
}: RealtimeProxySessionProps & { provider: RealtimeProvider }) {
    const hasRegistered = useRef(false)

    useEffect(() => {
        state.statusCallback = onStatusChange || null
        return () => { state.statusCallback = null }
    }, [onStatusChange])

    useEffect(() => {
        if (getSession && sendMessage && approvePermission && denyPermission) {
            registerSessionStore({
                getSession: (sessionId: string) =>
                    getSession(sessionId) as { agentState?: { requests?: Record<string, unknown> } } | null,
                sendMessage,
                approvePermission,
                denyPermission
            })
        }
    }, [getSession, sendMessage, approvePermission, denyPermission])

    useEffect(() => {
        if (!hasRegistered.current) {
            try {
                registerVoiceSession(new RealtimeProxyVoiceSession(api, provider))
                hasRegistered.current = true
                onRegistered?.()
            } catch (error) {
                console.error(`[${provider.label}] Failed to register voice session:`, error)
            }
        }
    }, [api]) // eslint-disable-line react-hooks/exhaustive-deps

    // Sync mic mute state — also persist to module state so startAudioCapture can apply it
    useEffect(() => {
        state.micMuted = micMuted
        if (state.recorder) {
            state.recorder.setMuted(micMuted)
        }
    }, [micMuted])

    useEffect(() => {
        return () => { teardown() }
    }, [])

    return null
}
