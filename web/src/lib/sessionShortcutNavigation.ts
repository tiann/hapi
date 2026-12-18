import type { SessionSummary } from '@/types/api'
import { isSessionUnreadInList } from '@/lib/sessionAttention'
import { createSessionComparator } from '@/lib/sessionListOrder'

const RECENT_SESSION_LIMIT = 10

export function getPendingQuestionIds(session?: SessionSummary): string[] {
    if (!session?.active) return []
    return [...(session.pendingRequestRefs ?? session.pendingRequests ?? [])]
        .filter(request => request.kind === 'input')
        .sort((a, b) => a.since - b.since || a.id.localeCompare(b.id))
        .map(request => request.id)
}

function getSessionShortcutOrder(orderedSessions: readonly SessionSummary[]): string[] {
    const questions = orderedSessions.filter(session => session.active && (
        session.pendingRequestKinds?.includes('input') || getPendingQuestionIds(session).length > 0
    ))
    const unread = orderedSessions.filter(isSessionUnreadInList)
    const recent = [...orderedSessions]
        .sort(createSessionComparator({ sort: 'last-message', activeFirst: false }))
        .slice(0, RECENT_SESSION_LIMIT)
    return [...new Set([...questions, ...unread, ...recent].map(session => session.id))]
}

export type SessionShortcutTarget = {
    sessionId: string
    questionId?: string
    cycle: readonly string[]
}

export function getSessionShortcutTarget(
    sessions: readonly SessionSummary[],
    currentId: string | null,
    previous: SessionShortcutTarget | null,
    focusedQuestionId?: string
): SessionShortcutTarget | null {
    const continuing = previous?.sessionId === currentId ? previous : null
    const currentQuestions = getPendingQuestionIds(sessions.find(session => session.id === currentId))
    const currentQuestionIndex = currentQuestions.indexOf(focusedQuestionId ?? continuing?.questionId ?? '')
    const nextQuestion = currentQuestions[currentQuestionIndex + 1]
    if (currentId && nextQuestion) {
        return { sessionId: currentId, questionId: nextQuestion, cycle: continuing?.cycle ?? [] }
    }

    // Keep the current pass in order as opening a chat can clear its unread status.
    const order = getSessionShortcutOrder(sessions)
    const eligible = new Set(order)
    const cycle = continuing?.cycle ?? []
    const previousIndex = cycle.indexOf(currentId ?? '')
    const remaining = previousIndex < 0 ? [] : cycle.slice(previousIndex + 1)
    const nextInCycle = remaining.find(id => eligible.has(id))
    const nextId = nextInCycle ?? order.find(id => id !== currentId)
    if (nextId) {
        return {
            sessionId: nextId,
            questionId: getPendingQuestionIds(sessions.find(session => session.id === nextId))[0],
            cycle: nextInCycle ? cycle : order
        }
    }

    if (currentId && currentQuestions.length > 1) {
        return { sessionId: currentId, questionId: currentQuestions[0], cycle: [] }
    }
    return null
}
