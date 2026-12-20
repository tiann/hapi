import { useEffect, useMemo } from 'react'
import { OPENAI_LIVE_RESPONSES_MODEL } from '@hapi/protocol/voice'
import { resolveOpenAILiveVoice } from '@hapi/protocol/voicePickerCatalog'
import { buildResolvedVoiceSystemPrompt } from '@/lib/voicePersonalitySession'
import { deliverVoiceSessionContextAfterConnect, isVoiceProactiveSummaryEnabled } from '@/lib/voiceContextStream'
import { readStoredVoiceSelection } from '@/lib/voicePickerPreferences'
import { useOptionalAddToast } from '@/lib/toast-context'
import { useTranslation } from '@/lib/use-translation'
import type { ApiClient } from '@/api/client'
import type { RealtimeVoiceSessionProps } from './RealtimeVoiceSession'
import { getCurrentRealtimeSessionId, registerVoiceSession, resetRealtimeSessionState } from './RealtimeSession'
import { registerSessionStore, realtimeClientTools } from './realtimeClientTools'
import { GeminiAudioPlayer } from './gemini/audioPlayer'
import { GeminiAudioRecorder } from './gemini/audioRecorder'
import { getPendingPermissionAnnouncements } from './hooks/voiceHooks'
import type { StatusCallback, VoiceSession, VoiceSessionConfig } from './types'

// A byte budget is a conservative upper bound for the provider's 500-token append limit.
const MAX_APPEND_BYTES = 480
const APPEND_EVENT_PREFIX = 'hapi-voice-context-'
const COMMENTARY_EVENT_PREFIX = 'hapi-voice-commentary-'
const SPOKEN_CONTEXT_TIMEOUT_MS = 60000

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
type PendingSpokenUpdate = {
    eventIds: Set<string>
    label: string
    permissionId?: string
    timeout: ReturnType<typeof setTimeout>
}
type PendingCommentary = { permissionId?: string; timeout: ReturnType<typeof setTimeout> }
type LiveEvent = {
    type: string
    delta?: string
    delegation_id?: string | null
    client_event_id?: string
    reason?: string
    error?: { message?: string; code?: string; client_event_id?: string }
    event?: { type: string; response_id?: string; response?: { id: string }; item?: ToolCall & { type: string } }
}

class OpenAILiveSession implements VoiceSession {
    private socket: WebSocket | null = null
    private player: GeminiAudioPlayer | null = null
    private recorder: GeminiAudioRecorder | null = null
    private pendingMicrophone: MediaStream | null = null
    private context: AudioContext | null = null
    private muted = false
    private appendSequence = 0
    private readonly pendingSpokenUpdates = new Map<string, PendingSpokenUpdate>()
    private deferredAnnouncements: string[] | null = null
    private deferredChatUpdates: string[] | null = null
    private readonly deferredPermissions = new Map<string, string>()
    private readonly pendingCommentary = new Map<string, PendingCommentary>()
    private readonly latePermissionCommentary = new Map<string, string>()
    private pendingBriefing: string | null = null
    private readonly announcedPermissions = new Set<string>()
    private readonly submittingPermissions = new Set<string>()
    onStatusChange?: StatusCallback
    onMissedAnnouncement?: () => void
    delegationSetupError?: string

    constructor(private readonly api: ApiClient) {}

    setMuted(muted: boolean): void {
        this.muted = muted
        this.recorder?.setMuted(muted)
    }

    private dispose(): void {
        const socket = this.socket
        this.socket = null
        for (const update of new Set(this.pendingSpokenUpdates.values())) clearTimeout(update.timeout)
        this.pendingSpokenUpdates.clear()
        this.deferredAnnouncements = null
        this.deferredChatUpdates = null
        this.deferredPermissions.clear()
        for (const commentary of this.pendingCommentary.values()) clearTimeout(commentary.timeout)
        this.pendingCommentary.clear()
        this.latePermissionCommentary.clear()
        this.pendingBriefing = null
        this.announcedPermissions.clear()
        this.submittingPermissions.clear()
        this.pendingMicrophone?.getTracks().forEach(track => track.stop())
        this.pendingMicrophone = null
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
        this.deferredAnnouncements = []
        this.deferredChatUpdates = []
        this.onStatusChange?.('connecting')
        let context: AudioContext | null = null
        try {
            context = new AudioContext({ sampleRate: 24000 })
            this.context = context
            await context.resume()
            const { wsUrl } = await this.api.fetchOpenAILiveConnection()
            if (this.context !== context) return
            const microphone = await navigator.mediaDevices.getUserMedia({ audio: { sampleRate: 24000, channelCount: 1 } })
            if (this.context !== context) {
                microphone.getTracks().forEach(track => track.stop())
                return
            }
            this.pendingMicrophone = microphone
            const url = new URL(wsUrl)
            url.searchParams.set('token', this.api.getAuthToken() || '')
            url.searchParams.set('voice', resolveOpenAILiveVoice(config.voiceName ?? readStoredVoiceSelection('openai-live')))
            if (config.language) url.searchParams.set('language', config.language)
            const prompt = buildResolvedVoiceSystemPrompt({ language: config.language, backend: 'openai-live' })
            const socket = new WebSocket(url)
            this.socket = socket
            await this.connect(socket, context, config, prompt)
        } catch (error) {
            if (this.context === context) {
                this.dispose()
                this.onStatusChange?.('error', error instanceof Error ? error.message : 'OpenAI Live unavailable')
            }
            throw error
        }
    }

    private connect(socket: WebSocket, context: AudioContext, config: VoiceSessionConfig, prompt: string): Promise<void> {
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

            socket.onopen = () => this.send({ type: 'hapi.openai-live.setup', instructions: prompt }, socket)
            socket.onmessage = async ({ data }) => {
                if (this.socket !== socket || typeof data !== 'string') return
                try {
                    const event: LiveEvent = JSON.parse(data)
                    if (event.type === 'session.started' && this.pendingMicrophone) {
                        const microphone = this.pendingMicrophone
                        this.pendingMicrophone = null
                        const recorder = new GeminiAudioRecorder(24000)
                        this.recorder = recorder
                        this.player = new GeminiAudioPlayer(context)
                        await recorder.start(audio => {
                            // GPT-Live needs continuous input, including while listening muted.
                            const padding = audio.match(/=+$/)?.[0] ?? ''
                            const payload = this.muted ? 'A'.repeat(audio.length - padding.length) + padding : audio
                            this.send({ type: 'session.input_audio.append', audio: payload }, socket)
                        }, error => {
                            if (connected) fail(error)
                            else {
                                clearTimeout(timeout)
                                reject(error)
                            }
                        }, microphone)
                        if (this.socket !== socket) {
                            recorder.dispose()
                            return
                        }
                        if (!microphone.getAudioTracks().some(track => track.readyState === 'live')) {
                            throw new Error('Microphone disconnected')
                        }
                        recorder.setMuted(this.muted)
                        connected = true
                        clearTimeout(timeout)
                        this.onStatusChange?.('connected')
                        resolve()
                        await deliverVoiceSessionContextAfterConnect({
                            initialContext: config.initialContext,
                            streamContextChunks: config.streamContextChunks,
                            sendChunk: chunk => {
                                if (socket === this.socket) this.sendContextualUpdate(chunk)
                            }
                        })
                        if (socket === this.socket) {
                            const chatUpdates = this.deferredChatUpdates ?? []
                            this.deferredChatUpdates = null
                            for (const update of chatUpdates) this.sendContextualUpdate(update)
                            const pending = getPendingPermissionAnnouncements(config.sessionId) ?? new Map(this.deferredPermissions)
                            const announcements = this.deferredAnnouncements ?? []
                            this.deferredPermissions.clear()
                            this.deferredAnnouncements = null
                            this.pendingBriefing = isVoiceProactiveSummaryEnabled()
                                ? this.pendingBriefing ?? 'Give a brief spoken summary of the connected coding session.'
                                : null
                            if (pending.size || announcements.length) {
                                for (const [id, message] of pending) this.sendSpokenUpdate(message, id)
                                for (const announcement of announcements) this.sendTextMessage(announcement)
                                this.sendBriefingWhenReady()
                            } else if (this.pendingBriefing) {
                                this.sendBriefingWhenReady()
                            } else {
                                this.sendTextMessage('Greet the user and invite them to speak.')
                            }
                        }
                    } else if (event.type === 'session.output_audio.delta' && event.delta) {
                        this.player?.enqueue(event.delta)
                    } else if (event.type === 'session.thinking.appended' && event.client_event_id) {
                        const update = this.pendingSpokenUpdates.get(event.client_event_id)
                        if (update) {
                            this.pendingSpokenUpdates.delete(event.client_event_id)
                            update.eventIds.delete(event.client_event_id)
                            if (update.eventIds.size === 0) {
                                clearTimeout(update.timeout)
                                const pending = update.permissionId ? getPendingPermissionAnnouncements(config.sessionId) : undefined
                                if (update.permissionId && pending && !pending.has(update.permissionId)) {
                                    this.sendBriefingWhenReady()
                                } else {
                                    this.appendCommentary(
                                        `Tell the user about ${update.label}, including the relevant details and any decision requested.`,
                                        update.permissionId
                                    )
                                }
                            }
                        }
                    } else if (event.type === 'session.commentary.appended' && event.client_event_id) {
                        this.settleCommentary(event.client_event_id, true)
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
                    } else if (event.type === 'session.closed' && connected) {
                        if (event.reason === 'connection_lost') {
                            fail(new Error('OpenAI Live connection lost'))
                        } else {
                            this.dispose()
                            resetRealtimeSessionState()
                            this.onStatusChange?.('disconnected')
                        }
                    } else if (event.type === 'error') {
                        if (event.error?.code === 'responses_validation_failed') {
                            throw new Error(this.delegationSetupError || 'GPT-Live could not configure the coding agent.')
                        }
                        if (!connected) throw new Error(event.error?.message || 'OpenAI Live API error')
                        const clientEventId = event.error?.client_event_id
                        const update = clientEventId ? this.pendingSpokenUpdates.get(clientEventId) : undefined
                        if (update) this.discardSpokenUpdate(update)
                        else if (clientEventId) this.settleCommentary(clientEventId, false)
                        // Errors without a client command can interrupt current speech.
                        // The close event or transport determines when the session ends.
                        if (!clientEventId) this.player?.clearQueue()
                        console.warn('[GPT-Live] Provider error', event.error?.code)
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
                if (connected) {
                    fail(new Error('OpenAI Live connection failed'))
                } else {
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
            else if (call.name === 'processPermissionRequest') {
                const requestId = args?.request_id
                if (typeof requestId !== 'string' || !this.announcedPermissions.has(requestId)) {
                    output = 'Ask the user to clarify which announced permission request they want to handle.'
                } else if (args.decision !== 'allow' && args.decision !== 'deny') {
                    output = 'Ask the user to explicitly allow or deny this permission request.'
                } else if (this.submittingPermissions.has(requestId)) {
                    output = 'This permission decision is still being submitted. Wait for the result.'
                } else {
                    this.submittingPermissions.add(requestId)
                    try {
                        output = await realtimeClientTools.processPermissionRequest({ decision: args.decision, request_id: requestId })
                        if (this.socket === socket && typeof output === 'string' && output.startsWith('done ')) {
                            this.announcedPermissions.delete(requestId)
                            for (const [eventId, permissionId] of this.latePermissionCommentary) {
                                if (permissionId === requestId) this.latePermissionCommentary.delete(eventId)
                            }
                        }
                    } finally {
                        if (this.socket === socket) this.submittingPermissions.delete(requestId)
                    }
                }
            }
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

    private discardSpokenUpdate(update: PendingSpokenUpdate): void {
        clearTimeout(update.timeout)
        for (const id of update.eventIds) this.pendingSpokenUpdates.delete(id)
        this.onMissedAnnouncement?.()
        this.sendBriefingWhenReady()
    }

    private settleCommentary(eventId: string, accepted: boolean): void {
        const latePermissionId = this.latePermissionCommentary.get(eventId)
        if (latePermissionId) {
            this.latePermissionCommentary.delete(eventId)
            const sessionId = getCurrentRealtimeSessionId()
            if (accepted && sessionId && getPendingPermissionAnnouncements(sessionId)?.has(latePermissionId)) {
                this.announcedPermissions.add(latePermissionId)
            }
            return
        }
        const commentary = this.pendingCommentary.get(eventId)
        if (!commentary) return
        clearTimeout(commentary.timeout)
        this.pendingCommentary.delete(eventId)
        if (!accepted) this.onMissedAnnouncement?.()
        else if (commentary.permissionId) this.announcedPermissions.add(commentary.permissionId)
        this.sendBriefingWhenReady()
    }

    private sendBriefingWhenReady(): void {
        if (!this.pendingBriefing || this.pendingCommentary.size || this.pendingSpokenUpdates.size) return
        const briefing = this.pendingBriefing
        this.pendingBriefing = null
        this.sendTextMessage(briefing)
    }

    private appendContext(
        type: 'session.commentary.append' | 'session.thinking.append',
        content: string,
        eventId = APPEND_EVENT_PREFIX + ++this.appendSequence
    ): void {
        this.send({ type, event_id: eventId, delegation_id: null, content })
    }

    private appendCommentary(content: string, permissionId?: string): void {
        const eventId = COMMENTARY_EVENT_PREFIX + ++this.appendSequence
        this.pendingCommentary.set(eventId, {
            permissionId,
            timeout: setTimeout(() => {
                this.settleCommentary(eventId, false)
                if (!permissionId) return
                const sessionId = getCurrentRealtimeSessionId()
                const pending = sessionId ? getPendingPermissionAnnouncements(sessionId) : undefined
                for (const [id, requestId] of this.latePermissionCommentary) {
                    if (pending && !pending.has(requestId)) this.latePermissionCommentary.delete(id)
                }
                if (!pending || pending.has(permissionId)) this.latePermissionCommentary.set(eventId, permissionId)
            }, SPOKEN_CONTEXT_TIMEOUT_MS),
        })
        this.appendContext('session.commentary.append', content, eventId)
    }

    sendTextMessage(message: string): void {
        if (this.deferredAnnouncements) {
            this.deferredAnnouncements.push(message)
            return
        }
        this.sendSpokenUpdate(message)
    }

    private sendSpokenUpdate(message: string, permissionId?: string): void {
        if (!message.trim() || this.socket?.readyState !== WebSocket.OPEN) return
        if (new TextEncoder().encode(message).length <= MAX_APPEND_BYTES) {
            this.appendCommentary(message, permissionId)
            return
        }
        const label = `HAPI voice update ${this.appendSequence + 1}`
        const chunks = Array.from(liveAppendChunks(`${label}:\n${message}`), content => ({
            content,
            eventId: APPEND_EVENT_PREFIX + ++this.appendSequence,
        }))
        const update: PendingSpokenUpdate = {
            label,
            permissionId,
            eventIds: new Set(chunks.map(chunk => chunk.eventId)),
            timeout: setTimeout(() => this.discardSpokenUpdate(update), SPOKEN_CONTEXT_TIMEOUT_MS),
        }
        for (const { content, eventId } of chunks) {
            this.pendingSpokenUpdates.set(eventId, update)
            this.appendContext('session.thinking.append', content, eventId)
        }
    }

    sendPermissionRequest(requestId: string, message: string): void {
        if (this.deferredAnnouncements) this.deferredPermissions.set(requestId, message)
        else this.sendSpokenUpdate(message, requestId)
    }

    sendChatUpdate(update: string): void {
        if (this.deferredChatUpdates) this.deferredChatUpdates.push(update)
        else this.sendContextualUpdate(update)
    }

    sendReadyUpdate(update: string): void {
        if (this.deferredAnnouncements || this.pendingBriefing) this.pendingBriefing = update
        else this.sendTextMessage(update)
    }

    sendContextualUpdate(update: string): void {
        if (!update.trim()) return
        for (const chunk of liveAppendChunks(update)) this.appendContext('session.thinking.append', chunk)
    }
}

export function OpenAILiveVoiceSession({
    api, micMuted = false, onStatusChange, onRegistered, getSession, sendMessage, approvePermission, denyPermission
}: RealtimeVoiceSessionProps) {
    const session = useMemo(() => new OpenAILiveSession(api), [api])
    const addToast = useOptionalAddToast()
    const { t } = useTranslation()
    useEffect(() => {
        session.onStatusChange = onStatusChange
    }, [session, onStatusChange])
    useEffect(() => {
        session.delegationSetupError = t('settings.voice.openaiLive.delegationError', { model: OPENAI_LIVE_RESPONSES_MODEL })
        session.onMissedAnnouncement = () => addToast?.({
            title: t('settings.voice.openaiLive.announcementTitle'),
            body: t('settings.voice.openaiLive.announcementMissed'),
            sessionId: getCurrentRealtimeSessionId() ?? '',
            url: '',
        })
    }, [session, addToast, t])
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
