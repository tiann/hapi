import { useEffect, useRef } from 'react'
import { registerVoiceSession, resetRealtimeSessionState } from './RealtimeSession'
import { registerSessionStore } from './realtimeClientTools'
import { fetchGeminiToken } from '@/api/voice'
import { GeminiAudioRecorder } from './gemini/audioRecorder'
import { GeminiAudioPlayer } from './gemini/audioPlayer'
import { handleGeminiFunctionCalls } from './gemini/toolAdapter'
import {
    VOICE_TURN_COMPLETE_WATCHDOG_MS,
    VOICE_WS_HANDSHAKE_TIMEOUT_MS,
    VOICE_WS_MAX_RECONNECT_ATTEMPTS,
    getVoiceReconnectDelayMs,
    hasLiveAudioTrack,
    resolveVoiceWsBaseUrl,
    shouldDropUplinkAudioFrame,
} from './voiceTransport'
import { buildGeminiLiveSetupMessage } from '@hapi/protocol/voice'
import { resolveGeminiLiveVoice } from '@hapi/protocol/voicePickerCatalog'
import {
    buildResolvedVoiceSystemPrompt,
    encodeVoiceSystemPromptForProxy,
    truncatePromptForProxy
} from '@/lib/voicePersonalitySession'
import { loadVoicePersonalityFromStorage } from '@/hooks/useVoicePersonality'
import { deliverVoiceSessionContextAfterConnect, isVoiceProactiveSummaryEnabled } from '@/lib/voiceContextStream'
import { readStoredVoiceSelection } from '@/lib/voicePickerPreferences'
import type { VoiceSession, VoiceSessionConfig, StatusCallback } from './types'
import type { ApiClient } from '@/api/client'
import type { Session } from '@/types/api'
import type { GeminiFunctionCall } from './gemini/toolAdapter'

const DEBUG = import.meta.env.DEV

// Default Gemini Live WebSocket API endpoint (Google direct)
const DEFAULT_GEMINI_LIVE_WS_BASE = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent'

interface GeminiLiveState {
    ws: WebSocket | null
    recorder: GeminiAudioRecorder | null
    player: GeminiAudioPlayer | null
    playbackContext: AudioContext | null
    mediaStream: MediaStream | null
    statusCallback: StatusCallback | null
    apiKey: string | null
    wsBaseUrl: string | null
    modelSpeaking: boolean
    micMuted: boolean
    handshakeTimer: ReturnType<typeof setTimeout> | null
    reconnectTimer: ReturnType<typeof setTimeout> | null
    turnCompleteWatchdogTimer: ReturnType<typeof setTimeout> | null
    reconnectAttempt: number
    intentionalClose: boolean
    sessionGeneration: number
}

const state: GeminiLiveState = {
    ws: null,
    recorder: null,
    player: null,
    playbackContext: null,
    mediaStream: null,
    statusCallback: null,
    apiKey: null,
    wsBaseUrl: null,
    modelSpeaking: false,
    micMuted: false,
    handshakeTimer: null,
    reconnectTimer: null,
    turnCompleteWatchdogTimer: null,
    reconnectAttempt: 0,
    intentionalClose: false,
    sessionGeneration: 0,
}

function clearTurnCompleteWatchdog(): void {
    if (state.turnCompleteWatchdogTimer !== null) {
        clearTimeout(state.turnCompleteWatchdogTimer)
        state.turnCompleteWatchdogTimer = null
    }
}

function armTurnCompleteWatchdog(generation: number): void {
    clearTurnCompleteWatchdog()
    state.turnCompleteWatchdogTimer = setTimeout(() => {
        state.turnCompleteWatchdogTimer = null
        if (state.sessionGeneration !== generation || !state.modelSpeaking) return
        console.warn('[GeminiLive] turnComplete watchdog triggered after 15s; restoring microphone state')
        state.modelSpeaking = false
        state.recorder?.setMuted(state.micMuted)
    }, VOICE_TURN_COMPLETE_WATCHDOG_MS)
}

function clearTimers(): void {
    if (state.handshakeTimer !== null) {
        clearTimeout(state.handshakeTimer)
        state.handshakeTimer = null
    }
    if (state.reconnectTimer !== null) {
        clearTimeout(state.reconnectTimer)
        state.reconnectTimer = null
    }
    clearTurnCompleteWatchdog()
}

function cleanup(options?: { preserveResourcesForReconnect?: boolean }) {
    const preserve = options?.preserveResourcesForReconnect === true
    clearTimers()
    if (!preserve) {
        state.intentionalClose = true
        state.sessionGeneration += 1
        state.reconnectAttempt = 0
    }
    if (state.recorder) {
        state.recorder.stop({ keepStream: preserve })
        state.recorder = null
    }
    if (!preserve && state.mediaStream) {
        state.mediaStream.getTracks().forEach((track) => {
            track.onended = null
            track.stop()
        })
        state.mediaStream = null
    }
    if (state.player) {
        if (preserve) {
            state.player.clearQueue()
        } else {
            state.player.dispose()
            state.player = null
        }
    }
    if (!preserve) {
        if (state.playbackContext && state.playbackContext.state !== 'closed') {
            void state.playbackContext.close()
        }
        state.playbackContext = null
    }
    if (state.ws) {
        const ws = state.ws
        state.ws = null
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close()
        }
    }
    // Always reset modelSpeaking so a restart doesn't begin with audio capture silenced
    state.modelSpeaking = false
}

class GeminiLiveVoiceSessionImpl implements VoiceSession {
    private api: ApiClient

    constructor(api: ApiClient) {
        this.api = api
    }

    private async connectWebSocket(
        config: VoiceSessionConfig,
        generation: number,
        isReconnect: boolean
    ): Promise<void> {
        if (state.sessionGeneration !== generation || state.intentionalClose) return

        // Get API key / proxy URL from hub
        console.log('[GeminiLive] Fetching token...')
        const tokenResp = await fetchGeminiToken(this.api)
        if (state.sessionGeneration !== generation || state.intentionalClose) return
        console.log('[GeminiLive] Token response:', { allowed: tokenResp.allowed, hasKey: !!tokenResp.apiKey, error: tokenResp.error })
        if (!tokenResp.allowed || !tokenResp.apiKey) {
            const msg = tokenResp.error ?? 'Gemini API key not available'
            console.error('[GeminiLive] Token failed:', msg)
            if (!isReconnect) {
                state.statusCallback?.('error', msg)
                cleanup()
            }
            throw new Error(msg)
        }
        state.apiKey = tokenResp.apiKey
        state.wsBaseUrl = tokenResp.wsUrl || null
        if (!state.wsBaseUrl) {
            const msg = 'Hub must provide wsUrl for Gemini connections — direct key connection is not supported'
            if (!isReconnect) {
                state.statusCallback?.('error', msg)
                cleanup()
            }
            throw new Error(msg)
        }

        // Acquire microphone stream once and reuse it across start + reconnects.
        if (!hasLiveAudioTrack(state.mediaStream)) {
            console.log('[GeminiLive] Requesting microphone...')
            try {
                state.mediaStream = await navigator.mediaDevices.getUserMedia({
                    audio: { sampleRate: 16000, channelCount: 1 }
                })
                console.log('[GeminiLive] Microphone granted')
            } catch (error) {
                console.error('[GeminiLive] Microphone denied:', error)
                if (!isReconnect) {
                    state.statusCallback?.('error', 'Microphone permission denied')
                    cleanup()
                }
                throw error
            }
        }
        if (state.sessionGeneration !== generation || state.intentionalClose) return

        // Connect WebSocket — resolve relative proxy paths against window.location.origin
        const isProxy = !!state.wsBaseUrl
        const wsBase = isProxy
            ? resolveVoiceWsBaseUrl(state.wsBaseUrl, '/api/voice/gemini-ws')
            : DEFAULT_GEMINI_LIVE_WS_BASE
        const authToken = this.api.getAuthToken() || ''
        const languageParam = config.language ? `&language=${encodeURIComponent(config.language)}` : ''
        const resolvedVoice = resolveGeminiLiveVoice(config.voiceName ?? readStoredVoiceSelection('gemini-live'))
        const voiceParam = `&voice=${encodeURIComponent(resolvedVoice)}`
        const systemInstruction = buildResolvedVoiceSystemPrompt({
            language: config.language,
            backend: 'gemini-live'
        })
        const encodedPrompt = encodeVoiceSystemPromptForProxy(truncatePromptForProxy(systemInstruction))
        const promptParam = `&systemPrompt=${encodeURIComponent(encodedPrompt)}`
        const prefs = loadVoicePersonalityFromStorage()
        const affectiveParam = prefs.gemini?.affective_dialog ? '&affectiveDialog=1' : ''
        const wsUrl = isProxy
            ? `${wsBase}${wsBase.includes('?') ? '&' : '?'}token=${encodeURIComponent(authToken)}${languageParam}${voiceParam}${promptParam}${affectiveParam}`
            : `${wsBase}?key=${encodeURIComponent(state.apiKey)}`
        console.log('[GeminiLive] Connecting WebSocket to:', wsBase, isProxy ? '(proxied)' : '(direct)')
        const ws = new WebSocket(wsUrl)
        state.ws = ws

        const scheduleReconnect = () => {
            if (state.sessionGeneration !== generation || state.intentionalClose) return
            if (state.reconnectAttempt >= VOICE_WS_MAX_RECONNECT_ATTEMPTS) {
                cleanup()
                resetRealtimeSessionState()
                state.statusCallback?.('disconnected')
                return
            }
            state.reconnectAttempt += 1
            const attempt = state.reconnectAttempt
            const delayMs = getVoiceReconnectDelayMs(attempt)
            cleanup({ preserveResourcesForReconnect: true })
            state.statusCallback?.('connecting')
            if (DEBUG) console.log(`[GeminiLive] Scheduling reconnect ${attempt}/${VOICE_WS_MAX_RECONNECT_ATTEMPTS} in ${delayMs}ms`)
            state.reconnectTimer = setTimeout(() => {
                state.reconnectTimer = null
                if (state.sessionGeneration !== generation || state.intentionalClose) return
                void this.connectWebSocket(config, generation, true).catch(() => {
                    scheduleReconnect()
                })
            }, delayMs)
        }

        return new Promise<void>((resolve, reject) => {
            let setupDone = false
            let settled = false

            const finishReject = (error: Error) => {
                if (settled) return
                settled = true
                clearTimers()
                reject(error)
            }

            state.handshakeTimer = setTimeout(() => {
                state.handshakeTimer = null
                if (setupDone || state.ws !== ws) return
                const err = new Error('WebSocket handshake timed out')
                if (state.ws === ws) {
                    state.ws = null
                }
                try {
                    ws.close()
                } catch {
                    // Ignore close errors during timeout cleanup
                }
                if (!isReconnect) {
                    cleanup()
                    state.statusCallback?.('error', err.message)
                }
                finishReject(err)
            }, VOICE_WS_HANDSHAKE_TIMEOUT_MS)

            ws.onopen = () => {
                if (DEBUG) console.log('[GeminiLive] WebSocket connected', isProxy ? '(hub sends setup)' : ', sending setup')

                // Proxied sessions: hub sends HAPI-owned setup server-side (see gemini-ws proxy).
                if (!isProxy) {
                    ws.send(JSON.stringify(buildGeminiLiveSetupMessage(
                        config.language,
                        resolvedVoice,
                        systemInstruction
                    )))
                }
            }

            ws.onmessage = async (event) => {
                if (state.ws !== ws) return
                let data: Record<string, unknown>
                try {
                    if (event.data instanceof Blob) {
                        const text = await event.data.text()
                        data = JSON.parse(text) as Record<string, unknown>
                    } else {
                        data = JSON.parse(event.data as string) as Record<string, unknown>
                    }
                } catch {
                    if (DEBUG) console.warn('[GeminiLive] Failed to parse message')
                    return
                }

                // Log all message types for debugging
                const msgKeys = Object.keys(data).filter(k => k !== 'serverContent' || !('modelTurn' in (data.serverContent as Record<string, unknown> || {})))
                if (!data.serverContent) {
                    console.log('[GeminiLive] Message:', msgKeys.join(', '), JSON.stringify(data).slice(0, 200))
                }

                // Setup complete
                if (data.setupComplete && !setupDone) {
                    setupDone = true
                    state.reconnectAttempt = 0
                    if (state.handshakeTimer !== null) {
                        clearTimeout(state.handshakeTimer)
                        state.handshakeTimer = null
                    }
                    if (DEBUG) console.log('[GeminiLive] Setup complete')

                    try {
                        await startAudioCapture(state.playbackContext!, state.mediaStream)
                    } catch (error) {
                        const message = error instanceof Error ? error.message : 'Microphone error'
                        if (!isReconnect) {
                            cleanup()
                            state.statusCallback?.('error', message)
                        }
                        finishReject(error instanceof Error ? error : new Error(message))
                        return
                    }
                    if (state.ws !== ws || state.sessionGeneration !== generation) return
                    state.statusCallback?.('connected')

                    if (!isReconnect) {
                        await deliverVoiceSessionContextAfterConnect({
                            streamContextChunks: config.streamContextChunks,
                            initialContext: config.initialContext,
                            sendChunk: (chunk) => sendClientContent(`[Context] ${chunk}`, false)
                        })

                        const proactive = isVoiceProactiveSummaryEnabled()
                        if (proactive) {
                            sendClientContent(
                                '[Summarize] Based on all session context above, give the user a brief spoken summary of what the coding agent has been doing, then wait.',
                                true
                            )
                        } else {
                            sendClientContent(
                                '[Greet the user. Say a brief hello and invite them to speak. Do not mention Gemini or any model name.]',
                                true
                            )
                        }
                    }

                    if (!settled) {
                        settled = true
                        resolve()
                    }
                    return
                }

                // Server content (audio / text / turn complete / interrupted)
                const serverContent = data.serverContent as {
                    modelTurn?: { parts?: Array<{ inlineData?: { data: string; mimeType: string }; text?: string }> }
                    turnComplete?: boolean
                    interrupted?: boolean
                } | undefined

                if (serverContent) {
                    if (serverContent.interrupted) {
                        clearTurnCompleteWatchdog()
                        state.player?.clearQueue()
                        state.modelSpeaking = false
                        state.recorder?.setMuted(state.micMuted)
                    }
                    if (serverContent.modelTurn?.parts) {
                        // Model is generating — mute mic to prevent barge-in from noise
                        if (!state.modelSpeaking) {
                            state.modelSpeaking = true
                            state.recorder?.setMuted(true)
                        }
                        // Reset 15s watchdog on every incoming modelTurn chunk so a dropped
                        // turnComplete event can never leave the microphone muted permanently.
                        armTurnCompleteWatchdog(generation)
                        for (const part of serverContent.modelTurn.parts) {
                            if (part.inlineData?.data) {
                                state.player?.enqueue(part.inlineData.data)
                            }
                            if (part.text) {
                                console.log('[GeminiLive] Text:', part.text)
                            }
                        }
                    }
                    if (serverContent.turnComplete) {
                        console.log('[GeminiLive] Turn complete')
                        clearTurnCompleteWatchdog()
                        // Restore to user's chosen mute state, not unconditionally unmuted
                        state.modelSpeaking = false
                        state.recorder?.setMuted(state.micMuted)
                    }
                }

                // Tool calls
                const toolCall = data.toolCall as {
                    functionCalls?: Array<{ name: string; args: Record<string, unknown>; id: string }>
                } | undefined

                if (toolCall?.functionCalls && toolCall.functionCalls.length > 0) {
                    console.log('[GeminiLive] Tool calls:', toolCall.functionCalls.map((c) => c.name))

                    const responses = await handleGeminiFunctionCalls(
                        toolCall.functionCalls as GeminiFunctionCall[]
                    )

                    // Send tool responses back
                    if (state.ws?.readyState === WebSocket.OPEN) {
                        state.ws.send(JSON.stringify({
                            toolResponse: {
                                functionResponses: responses.map((r) => ({
                                    id: r.id,
                                    name: r.name,
                                    response: r.response
                                }))
                            }
                        }))
                    }
                }
            }

            ws.onerror = (event) => {
                console.error('[GeminiLive] WebSocket error:', event)
                if (!setupDone && state.ws === ws) {
                    setupDone = true
                    if (!isReconnect) {
                        cleanup()
                        state.statusCallback?.('error', 'WebSocket connection failed')
                    }
                    finishReject(new Error('WebSocket connection failed'))
                }
            }

            ws.onclose = (event) => {
                if (state.ws !== ws) return
                state.ws = null
                if (state.handshakeTimer !== null) {
                    clearTimeout(state.handshakeTimer)
                    state.handshakeTimer = null
                }
                if (DEBUG) console.log('[GeminiLive] WebSocket closed:', event.code, event.reason)
                if (!setupDone) {
                    const message = event.reason || 'WebSocket closed before setup completed'
                    if (!isReconnect) {
                        cleanup()
                        resetRealtimeSessionState()
                        state.statusCallback?.('error', message)
                    }
                    finishReject(new Error(message))
                    return
                }
                if (!state.intentionalClose && state.sessionGeneration === generation) {
                    scheduleReconnect()
                    return
                }
                cleanup()
                resetRealtimeSessionState()
                state.statusCallback?.('disconnected')
            }
        })
    }

    async startSession(config: VoiceSessionConfig): Promise<void> {
        cleanup()
        state.intentionalClose = false
        state.reconnectAttempt = 0
        const generation = state.sessionGeneration
        state.statusCallback?.('connecting')

        // Create playback AudioContext immediately while still inside the user
        // gesture (click/tap). Mobile browsers require this for autoplay policy.
        // Store in state so cleanup() can close it on failure or stop.
        state.playbackContext = new AudioContext({ sampleRate: 24000 })
        await state.playbackContext.resume()

        await this.connectWebSocket(config, generation, false)
    }

    async endSession(): Promise<void> {
        cleanup()
        resetRealtimeSessionState()
        state.statusCallback?.('disconnected')
    }

    sendTextMessage(message: string): void {
        sendClientContent(message)
    }

    sendContextualUpdate(update: string): void {
        // Append context without triggering a response — turnComplete: false accumulates
        // silently until the next sendTextMessage fires with turnComplete: true
        sendClientContent(`[System Context Update] ${update}`, false)
    }
}

function sendClientContent(text: string, turnComplete = true): void {
    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) return
    state.ws.send(JSON.stringify({
        clientContent: {
            turns: [{ role: 'user', parts: [{ text }] }],
            turnComplete
        }
    }))
}

function sendAudioChunk(base64Pcm: string): void {
    // Drop stale audio frames when the WS send buffer backs up >= 64 KiB
    if (shouldDropUplinkAudioFrame(state.ws)) return
    // Don't send audio while model is speaking
    if (state.modelSpeaking) return
    state.ws!.send(JSON.stringify({
        realtimeInput: {
            mediaChunks: [{
                mimeType: 'audio/pcm;rate=16000',
                data: base64Pcm
            }]
        }
    }))
}

async function startAudioCapture(playbackContext: AudioContext, mediaStream: MediaStream | null): Promise<void> {
    if (!state.player) {
        state.player = new GeminiAudioPlayer(playbackContext)
    }
    state.recorder = new GeminiAudioRecorder()

    await state.recorder.start(
        (pcm16Chunk) => sendAudioChunk(pcm16Chunk),
        (error) => {
            console.error('[GeminiLive] Audio capture error:', error)
            state.statusCallback?.('error', 'Microphone error')
        },
        mediaStream
    )

    // Apply mute state after recorder has a stream — safe to call either way
    state.recorder.setMuted(state.micMuted)
}

// --- React component ---

export interface GeminiLiveVoiceSessionProps {
    api: ApiClient
    micMuted?: boolean
    onStatusChange?: StatusCallback
    onRegistered?: () => void
    getSession?: (sessionId: string) => Session | null
    sendMessage?: (sessionId: string, message: string) => void
    approvePermission?: (sessionId: string, requestId: string) => Promise<void>
    denyPermission?: (sessionId: string, requestId: string) => Promise<void>
}

export function GeminiLiveVoiceSession({
    api,
    micMuted = false,
    onStatusChange,
    onRegistered,
    getSession,
    sendMessage,
    approvePermission,
    denyPermission
}: GeminiLiveVoiceSessionProps) {
    const hasRegistered = useRef(false)

    // Store status callback
    useEffect(() => {
        state.statusCallback = onStatusChange || null
        return () => { state.statusCallback = null }
    }, [onStatusChange])

    // Register session store for client tools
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

    // Register voice session once
    useEffect(() => {
        if (!hasRegistered.current) {
            try {
                registerVoiceSession(new GeminiLiveVoiceSessionImpl(api))
                hasRegistered.current = true
                onRegistered?.()
            } catch (error) {
                console.error('[GeminiLive] Failed to register voice session:', error)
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


    // Cleanup on unmount
    useEffect(() => {
        return () => {
            cleanup()
        }
    }, [])

    return null
}
