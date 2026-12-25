import { memo, useCallback, useLayoutEffect, useSyncExternalStore } from 'react'
import { stripNotifySummaryFooter } from '@hapi/protocol/messages'
import { useAuiState } from '@assistant-ui/react'
import { MarkdownRenderer } from '@/components/MarkdownRenderer'
import { ReasoningPanel } from '@/components/assistant-ui/reasoning'
import { useConciseChatMode } from '@/hooks/useConciseChatMode'
import { useSessionSummaryInChat } from '@/hooks/useSessionSummaryInChat'
import type { HappyChatMessageMetadata } from '@/lib/assistant-runtime'
import { getLiveText, getPanelOpen, rememberPanelOpen, reportLiveTextRenderCost, subscribeLiveText, type LiveTextView } from '@/lib/live-text-store'

const SUMMARY_MARKER = 'AGENT_NOTIFY_SUMMARY'

/** Drops the machine footer, including one whose marker is only partly written. */
export function hideLiveSummaryFooter(text: string): string {
    const stripped = stripNotifySummaryFooter(text)
    if (stripped !== text) return stripped
    const lineStart = text.lastIndexOf('\n') + 1
    const lastLine = text.slice(lineStart).trimStart()
    if (lastLine.startsWith(SUMMARY_MARKER) || (lastLine.length >= 4 && SUMMARY_MARKER.startsWith(lastLine))) {
        return text.slice(0, lineStart)
    }
    return text
}

/** Blocks are parsed on their own, so a reference link needs its definition from another block. */
function withDefinitions(block: string, definitions: string): string {
    return definitions && block.includes('[') ? `${block}\n\n${definitions}` : block
}

const LiveBlock = memo(function LiveBlock({ text, className }: { text: string; className?: string }) {
    return <MarkdownRenderer content={text} className={className} />
})

/** An unfinished code fence stays plain: highlighting it again on every update is expensive. */
function OpenBlock({ text, inFence, className }: { text: string; inFence: boolean; className?: string }) {
    if (!text.trim()) return null
    const code = inFence ? /^ {0,3}(?:`{3,}|~{3,})[^\n]*\n?([\s\S]*)$/.exec(text) : null
    if (!code) return <LiveBlock text={text} className={className} />
    return (
        <pre className="overflow-x-auto rounded-md bg-[var(--app-code-bg)] p-2 font-mono text-sm">
            <code>{code[1]}</code>
        </pre>
    )
}

function LiveStream({ view }: { view: LiveTextView }) {
    const showSummary = useSessionSummaryInChat()
    const reasoning = view.kind === 'reasoning'
    const className = reasoning ? 'aui-reasoning-content text-[13.5px] text-[var(--app-hint)]' : undefined
    const open = reasoning || showSummary || view.openInFence ? view.open : hideLiveSummaryFooter(view.open)
    const content = (
        <div className="flex min-w-0 flex-col gap-3">
            {view.blocks.map((block, index) => <LiveBlock key={index} text={withDefinitions(block, view.definitions)} className={className} />)}
            <OpenBlock text={view.openInFence ? open : withDefinitions(open, view.definitions)} inFence={view.openInFence} className={className} />
        </div>
    )
    return reasoning
        ? (
            <ReasoningPanel streaming defaultOpen={getPanelOpen(view.streamId)} onToggle={(isOpen) => rememberPanelOpen(view.streamId, isOpen)}>
                {content}
            </ReasoningPanel>
        )
        : content
}

/**
 * Text the agent is still writing, below the stored messages. Hidden while the
 * reader browses older messages.
 */
export function LiveText({ sessionId, hidden = false }: { sessionId: string; hidden?: boolean }) {
    const startedAt = performance.now()
    const { conciseChatMode } = useConciseChatMode()
    const views = useSyncExternalStore(
        useCallback((listener) => subscribeLiveText(sessionId, listener), [sessionId]),
        useCallback(() => getLiveText(sessionId), [sessionId])
    )
    // Hide a stream in the same render that shows its completed message.
    const shownIds = useAuiState((state) => {
        const completed = views.flatMap((view) => view.completedBy ?? [])
        if (completed.length === 0) return ''
        const recent = state.thread.messages.slice(-10).flatMap((message) =>
            (message.metadata.custom as Partial<HappyChatMessageMetadata> | undefined)?.sourceMessageIds ?? [])
        return completed.filter((id) => recent.includes(id)).join(' ')
    })

    useLayoutEffect(() => {
        // A hidden page gets no frames, so the time would include all of that wait.
        if (views.length === 0 || document.hidden) return
        // Observers, layout and paint often cost more than the render, so measure
        // until the first task after the next frame.
        let timer: ReturnType<typeof setTimeout> | undefined
        const frame = requestAnimationFrame(() => {
            timer = setTimeout(() => reportLiveTextRenderCost(performance.now() - startedAt))
        })
        return () => {
            cancelAnimationFrame(frame)
            clearTimeout(timer)
        }
    }, [views])

    const shown = shownIds.split(' ')
    const visible = views.filter((view) => (!view.completedBy || !shown.includes(view.completedBy))
        && !(conciseChatMode && view.kind === 'reasoning'))
    if (hidden || visible.length === 0) return null
    return (
        <div data-testid="live-text" className="mt-3 flex min-w-0 max-w-full flex-col gap-3 overflow-x-hidden px-1">
            {visible.map((view) => <LiveStream key={view.streamId} view={view} />)}
        </div>
    )
}
