import { isOperatorQuestionTool } from '@hapi/protocol'
import type { Session, SessionSummary } from '@/types/api'
import { isSessionUnreadInList } from '@/lib/sessionAttention'
import { createSessionComparator } from '@/lib/sessionListOrder'

const RECENT_SESSION_LIMIT = 10

function getPendingQuestionIds(session?: SessionSummary): string[] {
    if (!session?.active) return []
    const ids = [...(session.pendingRequestRefs ?? session.pendingRequests ?? [])]
        .filter(request => {
            if (request.kind !== 'input') return false
            const tool = request.tool ?? session.pendingRequests.find(preview => preview.id === request.id)?.tool
            return tool ? isOperatorQuestionTool(tool) : request.nonBlocking === true
        })
        .sort((a, b) => a.since - b.since || a.id.localeCompare(b.id))
        .map(request => request.id)
    const first = session.firstPendingQuestionId
    if (first && ids[0] !== first) return [first, ...ids.filter(id => id !== first)]
    return ids
}

export type SessionShortcutTarget = {
    sessionId: string
    questionId?: string
}

export function getSessionShortcutTarget(
    sessions: readonly SessionSummary[],
    currentId: string | null,
    previous: SessionShortcutTarget | null,
    focusedQuestionId?: string,
    currentSession?: Pick<Session, 'id' | 'active' | 'agentState' | 'agentStateVersion' | 'updatedAt'>,
    readableSessions: readonly SessionSummary[] = sessions
): SessionShortcutTarget | null {
    const continuing = previous?.sessionId === currentId ? previous : null
    const currentSummary = sessions.find(session => session.id === currentId)
    const currentQuestions = currentSession && currentSession.id === currentId
        && currentSession.agentStateVersion >= (currentSummary?.agentStateVersion ?? 0)
        ? Object.entries(currentSession.active ? currentSession.agentState?.requests ?? {} : {})
            .filter(([, request]) => isOperatorQuestionTool(request.tool))
            .sort(([aId, a], [bId, b]) => (a.createdAt ?? currentSession.updatedAt) - (b.createdAt ?? currentSession.updatedAt)
                || aId.localeCompare(bId))
            .map(([id]) => id)
        : getPendingQuestionIds(currentSummary)
    if (currentId && currentQuestions.length > 0) {
        const currentQuestionIndex = currentQuestions.indexOf(focusedQuestionId ?? continuing?.questionId ?? '')
        const questionId = currentQuestions[(currentQuestionIndex + 1) % currentQuestions.length]
        return { sessionId: currentId, questionId }
    }

    // Check current attention on each press, even during a recent-session cycle.
    for (const session of sessions) {
        if (session.id === currentId || !session.active) continue
        const questionId = session.firstPendingQuestionId === undefined
            ? getPendingQuestionIds(session)[0]
            : session.firstPendingQuestionId
        if (questionId) {
            return { sessionId: session.id, questionId }
        }
    }

    const currentIndex = readableSessions.findIndex(session => session.id === currentId)
    const unread = readableSessions.slice(currentIndex + 1).find(isSessionUnreadInList)
        ?? readableSessions.slice(0, Math.max(0, currentIndex)).find(isSessionUnreadInList)
    if (unread) return { sessionId: unread.id }

    const recent = [...readableSessions]
        .sort(createSessionComparator({ sort: 'last-message', activeFirst: false }))
        .slice(0, RECENT_SESSION_LIMIT)
    if (recent.length === 0) return null
    const currentRecentIndex = recent.findIndex(session => session.id === currentId)
    const nextRecent = recent[(currentRecentIndex + 1) % recent.length]
    return nextRecent && nextRecent.id !== currentId ? { sessionId: nextRecent.id } : null
}
