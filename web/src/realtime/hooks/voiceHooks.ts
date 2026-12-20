import { getCurrentRealtimeSessionId, getVoiceSession, isVoiceSessionStarted } from '../RealtimeSession'
import {
    formatNewMessages,
    formatPermissionRequest,
    formatReadyEvent,
    formatSessionFocus,
    formatSessionFull,
    formatSessionOffline,
    formatSessionOnline,
    extractLastAssistantSpeakable
} from './contextFormatters'
import { VOICE_CONFIG } from '../voiceConfig'
import { buildSessionVoiceContextPlan, type SessionVoiceContextPlan } from './voiceContextPlan'
import { getFlavorLabel, isKnownFlavor } from '@hapi/protocol'
import type { DecryptedMessage, Session, SessionMetadataSummary } from '@/types/api'

interface SessionMetadata {
    summary?: { text?: string }
    path?: string
    machineId?: string
}

/**
 * Resolve the display label for the session's agent flavor. Falls back to a
 * generic "coding agent" string for unknown or missing flavors so the voice
 * context never bottoms out with a literal "undefined" or the old hardcoded
 * "Claude Code" (closes #680).
 */
function getAgentLabel(session: Session | null): string {
    const flavor = (session?.metadata as SessionMetadataSummary | undefined)?.flavor
    return isKnownFlavor(flavor) ? getFlavorLabel(flavor) : 'coding agent'
}

export function getPendingPermissionAnnouncements(sessionId: string): Map<string, string> | undefined {
    if (VOICE_CONFIG.DISABLE_PERMISSION_REQUESTS) return new Map()
    const session = sessionGetter?.(sessionId)
    if (!session) return undefined
    const agent = getAgentLabel(session)
    return new Map(Object.entries(session.agentState?.requests ?? {}).map(([id, request]) => [
        id,
        formatPermissionRequest(session.id, id, request.tool, request.arguments, agent),
    ]))
}

// Track which sessions have been reported
const shownSessions = new Set<string>()
let lastFocusSession: string | null = null

// Session and message store references
let sessionGetter: ((sessionId: string) => Session | null) | null = null
let messagesGetter: ((sessionId: string) => DecryptedMessage[]) | null = null

/**
 * Register the session and message getters for voice hooks
 */
export function registerVoiceHooksStore(
    getSession: (sessionId: string) => Session | null,
    getMessages: (sessionId: string) => DecryptedMessage[]
) {
    sessionGetter = getSession
    messagesGetter = getMessages
}

function reportContextualUpdate(update: string | null | undefined) {
    if (VOICE_CONFIG.ENABLE_DEBUG_LOGGING) {
        console.log('[Voice] Reporting contextual update:', update)
    }
    if (!update) return
    const voice = getVoiceSession()
    if (!voice || !isVoiceSessionStarted()) return
    voice.sendContextualUpdate(update)
}

function reportTextUpdate(update: string | null | undefined) {
    if (VOICE_CONFIG.ENABLE_DEBUG_LOGGING) {
        console.log('[Voice] Reporting text update:', update)
    }
    if (!update) return
    const voice = getVoiceSession()
    if (!voice || !isVoiceSessionStarted()) return
    voice.sendTextMessage(update)
}

function reportSession(sessionId: string) {
    if (shownSessions.has(sessionId)) return
    shownSessions.add(sessionId)

    const session = sessionGetter?.(sessionId) ?? null
    if (!session) return

    const messages = messagesGetter?.(sessionId) ?? []
    const contextUpdate = formatSessionFull(session, messages, getAgentLabel(session))
    reportContextualUpdate(contextUpdate)
}


export const voiceHooks = {
    /**
     * Called when a session comes online/connects
     */
    onSessionOnline(sessionId: string, metadata?: SessionMetadata) {
        if (VOICE_CONFIG.DISABLE_SESSION_STATUS) return

        reportSession(sessionId)
        const contextUpdate = formatSessionOnline(sessionId, metadata)
        reportContextualUpdate(contextUpdate)
    },

    /**
     * Called when a session goes offline/disconnects
     */
    onSessionOffline(sessionId: string, metadata?: SessionMetadata) {
        if (VOICE_CONFIG.DISABLE_SESSION_STATUS) return

        reportSession(sessionId)
        const contextUpdate = formatSessionOffline(sessionId, metadata)
        reportContextualUpdate(contextUpdate)
    },

    /**
     * Called when user navigates to/views a session
     */
    onSessionFocus(sessionId: string, metadata?: SessionMetadata) {
        if (VOICE_CONFIG.DISABLE_SESSION_FOCUS) return
        if (lastFocusSession === sessionId) return
        lastFocusSession = sessionId
        reportSession(sessionId)
        reportContextualUpdate(formatSessionFocus(sessionId, metadata))
    },

    /**
     * Called when the active agent requests permission for a tool use
     */
    onPermissionRequested(sessionId: string, requestId: string, toolName: string, toolArgs: unknown) {
        if (VOICE_CONFIG.DISABLE_PERMISSION_REQUESTS) return

        const session = sessionGetter?.(sessionId) ?? null
        reportSession(sessionId)
        const message = formatPermissionRequest(sessionId, requestId, toolName, toolArgs, getAgentLabel(session))
        const voice = getVoiceSession()
        if (voice?.sendPermissionRequest) {
            if (getCurrentRealtimeSessionId() === sessionId) voice.sendPermissionRequest(requestId, message)
            return
        }
        reportTextUpdate(message)
    },

    /**
     * Called when agent sends messages
     */
    onMessages(sessionId: string, messages: DecryptedMessage[]) {
        if (VOICE_CONFIG.DISABLE_MESSAGES) return

        const session = sessionGetter?.(sessionId) ?? null
        reportSession(sessionId)
        const update = formatNewMessages(sessionId, messages, getAgentLabel(session))
        if (!update) return
        const voice = getVoiceSession()
        if (voice?.sendChatUpdate && getCurrentRealtimeSessionId() === sessionId) {
            voice.sendChatUpdate(update)
            return
        }
        reportContextualUpdate(update)
    },

    /**
     * Build bootstrap + deferred stream plan when voice starts.
     */
    prepareVoiceSession(sessionId: string): SessionVoiceContextPlan {
        if (VOICE_CONFIG.ENABLE_DEBUG_LOGGING) {
            console.log('[Voice] Voice session started for:', sessionId)
        }
        shownSessions.clear()

        const session = sessionGetter?.(sessionId) ?? null
        const messages = messagesGetter?.(sessionId) ?? []
        const plan = buildSessionVoiceContextPlan(session, messages, getAgentLabel(session))
        shownSessions.add(sessionId)
        return plan
    },

    /** @deprecated Use prepareVoiceSession().bootstrap */
    onVoiceStarted(sessionId: string): string {
        return voiceHooks.prepareVoiceSession(sessionId).bootstrap
    },

    /**
     * Called when Claude Code finishes processing (ready event)
     */
    onReady(sessionId: string) {
        if (VOICE_CONFIG.DISABLE_READY_EVENTS) return

        reportSession(sessionId)
        const messages = messagesGetter?.(sessionId) ?? []
        const lastAssistantText = extractLastAssistantSpeakable(messages)
        const update = formatReadyEvent(sessionId, lastAssistantText)
        const proactive = localStorage.getItem('hapi-voice-proactive') === 'true'
        if (proactive) {
            const voice = getVoiceSession()
            if (voice?.sendReadyUpdate && getCurrentRealtimeSessionId() === sessionId) voice.sendReadyUpdate(update)
            else reportTextUpdate(update)
        } else {
            reportContextualUpdate(update)
        }
    },

    /**
     * Called when voice session stops
     */
    onVoiceStopped() {
        if (VOICE_CONFIG.ENABLE_DEBUG_LOGGING) {
            console.log('[Voice] Voice session stopped')
        }
        shownSessions.clear()
        lastFocusSession = null
    }
}
