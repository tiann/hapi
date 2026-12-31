import type { ReactNode } from 'react'
import { createContext, useCallback, useContext, useMemo, useRef, useState } from 'react'
import { ChatCodeWrapScrollContext, type ChatCodeWrapScroll } from './code-wrap-scroll-context'
import type { ApiClient } from '@/api/client'
import type { TerminalToolDisplayMode } from '@/hooks/useToolCardDisplayMode'
import type { SessionMetadataSummary } from '@/types/api'
import { haveSameEntries } from '@/lib/stable-entries'

export type OlderHistoryLoadResult = 'loaded' | 'transient-stop' | 'terminal-stop'

export type HappyChatContextValue = {
    api: ApiClient
    sessionId: string
    metadata: SessionMetadataSummary | null
    terminalToolDisplayMode: TerminalToolDisplayMode
    /** Hub-wide AGENT_NOTIFY_SUMMARY chat display; polled once at chat shell. */
    showSessionSummaryInChat: boolean
    /** Effective hub input translation for this session; labels in-flight sends "Translating…". */
    inputTranslationEnabled?: boolean
    disabled: boolean
    allowInactiveFork?: boolean
    onRefresh: () => void
    codexPlanProposalId?: string | null
    onContinuePlan?: (planId: string) => void
    continuedPlanIds?: ReadonlySet<string>
    onRetryMessage?: (localId: string) => void
    historyActionPending?: boolean
    onBranchConversation?: (messageLocalId?: string, messageId?: string) => void
    onForkConversation?: (messageLocalId?: string) => Promise<void>
    onRewindConversation?: (messageLocalId: string) => Promise<void>
    isLatestCompletedBoundary?: (messageId: string) => boolean
    assistantForkPoints?: ReadonlyMap<string, string>
    onShareTurn?: (
        messageElement: HTMLElement | string | null,
        clientY?: number,
        fallbackSnapshot?: { html: string; text: string; role?: 'user' | 'assistant' }
    ) => void
    hasMoreMessages: boolean
    isSyncingTail: boolean
    isLoadingMoreMessages: boolean
    onNestedScrollFollowChange?: (followLatest: boolean) => void
    loadOlderMessagesPreservingScroll: () => Promise<OlderHistoryLoadResult>
    /** Session-scoped manual open/close memory for tool groups. */
    toolGroupOpen?: ToolGroupOpenStore
}

const HappyChatContext = createContext<HappyChatContextValue | null>(null)

const NO_CONTINUED_PLAN_IDS: ReadonlySet<string> = new Set()

/** How many hand-toggled tool groups one session keeps a manual state for. */
const MAX_TOOL_GROUP_CHOICES = 64

type ToolGroupChoice = {
    readonly open: boolean
    readonly toolIds: ReadonlySet<string>
}

/**
 * Manual open/close choices for tool groups. Paging can remount a card or trim
 * its run from either end, so a choice is found by any tool it still holds.
 */
export type ToolGroupOpenStore = {
    /** Manual state of the group holding any of `toolIds`, or null when untouched. */
    getOpen: (toolIds: readonly string[]) => boolean | null
    /** Remember a manual open/close for the group holding these tools. */
    setOpen: (toolIds: readonly string[], open: boolean) => void
}

export function createToolGroupOpenStore(): ToolGroupOpenStore {
    const choices = new Map<string, ToolGroupChoice>()
    const findChoice = (toolIds: readonly string[]): string | null => {
        for (const [key, choice] of choices) {
            for (const toolId of toolIds) {
                if (choice.toolIds.has(toolId)) return key
            }
        }
        return null
    }
    return {
        getOpen(toolIds) {
            const key = findChoice(toolIds)
            return key === null ? null : choices.get(key)?.open ?? null
        },
        setOpen(toolIds, open) {
            const key = findChoice(toolIds)
            const nextToolIds = new Set(toolIds)
            if (key !== null) {
                choices.set(key, { open, toolIds: nextToolIds })
                return
            }
            if (choices.size >= MAX_TOOL_GROUP_CHOICES) {
                const oldest = choices.keys().next().value
                if (oldest !== undefined) choices.delete(oldest)
            }
            choices.set(toolIds[0] ?? '', { open, toolIds: nextToolIds })
        }
    }
}

function equalContextValues(a: HappyChatContextValue, b: HappyChatContextValue): boolean {
    const keys = Object.keys(a) as (keyof HappyChatContextValue)[]
    if (keys.length !== Object.keys(b).length) return false
    for (const key of keys) {
        if (!haveSameEntries(a[key], b[key])) return false
    }
    return true
}

export function HappyChatProvider(props: {
    value: HappyChatContextValue
    codeWrapScroll?: ChatCodeWrapScroll
    children: ReactNode
}) {
    // Keep dismissal outside virtualized cards so recycling cannot revive a menu.
    const [continued, setContinued] = useState<{ sessionId: string; ids: ReadonlySet<string> }>({
        sessionId: props.value.sessionId, ids: new Set()
    })
    const ids = continued.sessionId === props.value.sessionId ? continued.ids : NO_CONTINUED_PLAN_IDS
    const latestValueRef = useRef(props.value)
    latestValueRef.current = props.value
    // Choices belong to the session they were made in.
    const toolGroupOpenRef = useRef<{ sessionId: string; store: ToolGroupOpenStore } | null>(null)
    const toolGroupOpen = useMemo(() => {
        const current = toolGroupOpenRef.current
        if (current && current.sessionId === props.value.sessionId) return current.store
        const store = createToolGroupOpenStore()
        toolGroupOpenRef.current = { sessionId: props.value.sessionId, store }
        return store
    }, [props.value.sessionId])

    const onContinuePlan = useCallback((planId: string) => {
        const latest = latestValueRef.current
        if (!latest.onContinuePlan) return
        if (latest.disabled || latest.codexPlanProposalId !== planId || ids.has(planId)) return
        setContinued({ sessionId: latest.sessionId, ids: new Set([...ids, planId]) })
        latest.onContinuePlan(planId)
    }, [ids])

    const candidate: HappyChatContextValue = {
        ...latestValueRef.current,
        continuedPlanIds: ids,
        onContinuePlan: latestValueRef.current.onContinuePlan ? onContinuePlan : undefined,
        toolGroupOpen
    }
    // Rows subscribe to this context. A fresh object on every chat re-render
    // would re-render all of them even when only one block changed.
    const stableValueRef = useRef<HappyChatContextValue | null>(null)
    if (!stableValueRef.current || !equalContextValues(stableValueRef.current, candidate)) {
        stableValueRef.current = candidate
    }
    const value = stableValueRef.current
    return (
        <HappyChatContext.Provider value={value}>
            <ChatCodeWrapScrollContext.Provider value={props.codeWrapScroll}>
                {props.children}
            </ChatCodeWrapScrollContext.Provider>
        </HappyChatContext.Provider>
    )
}

/**
 * Content written by another session: its file links and images belong to that
 * session's workspace. While that is unknown they render as text.
 */
export function OtherSessionContentScope(props: { sessionId: string; workspacePath: string | null; children: ReactNode }) {
    const chat = useContext(HappyChatContext)
    const { sessionId, workspacePath } = props
    const value = useMemo(
        () => chat && workspacePath ? { ...chat, sessionId, metadata: { path: workspacePath, host: '' } } : null,
        [chat, sessionId, workspacePath]
    )
    return <HappyChatContext.Provider value={value}>{props.children}</HappyChatContext.Provider>
}

export function useOptionalHappyChatContext(): HappyChatContextValue | null {
    return useContext(HappyChatContext)
}

export function useHappyChatContext(): HappyChatContextValue {
    const ctx = useOptionalHappyChatContext()
    if (!ctx) {
        throw new Error('HappyChatContext is missing')
    }
    return ctx
}
