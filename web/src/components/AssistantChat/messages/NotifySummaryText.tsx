import { useLayoutEffect, useRef, useState } from 'react'
import { useAuiState, useMessagePartText, useSmooth, type TextMessagePartComponent, type TextMessagePartProps } from '@assistant-ui/react'
import type { ReactNode } from 'react'
import { splitNotifySummary, stripNotifySummaryFooter, type NotifySummary } from '@hapi/protocol/messages'
import { MarkdownRenderer } from '@/components/MarkdownRenderer'
import { MarkdownText } from '@/components/assistant-ui/markdown-text'
import { CheckIcon } from '@/components/icons'
import { useSessionSummaryInChat } from '@/hooks/useSessionSummaryInChat'
import type { FragmentState, HappyRuntimeExtras } from '@/lib/assistant-runtime'
import { useTranslation } from '@/lib/use-translation'

type SummaryStatusPresentation = {
    labelKey: string
    marker: 'check' | 'dot'
    markerClassName: string
}

const SUMMARY_STATUS_PRESENTATIONS: Record<string, SummaryStatusPresentation> = {
    done: { labelKey: 'session.summary.status.done', marker: 'check', markerClassName: 'text-[var(--app-badge-success-text)]' },
    blocked: { labelKey: 'session.summary.status.blocked', marker: 'dot', markerClassName: 'bg-[var(--app-badge-warning-text)]' },
    needs_review: { labelKey: 'session.summary.status.needsReview', marker: 'dot', markerClassName: 'bg-[var(--app-badge-warning-text)]' },
    needs_decision: { labelKey: 'session.summary.status.needsDecision', marker: 'dot', markerClassName: 'bg-[var(--app-badge-warning-text)]' },
    failed: { labelKey: 'session.summary.status.failed', marker: 'dot', markerClassName: 'bg-[var(--app-badge-error-text)]' },
    stalled: { labelKey: 'session.summary.status.stalled', marker: 'dot', markerClassName: 'bg-[var(--app-badge-warning-text)]' }
}

function normalizeStatus(status: string | undefined): string {
    return status?.trim().toLowerCase() ?? ''
}

function humanizeStatus(status: string): string {
    return status
        .replaceAll('_', ' ')
        .replace(/\b\w/g, (character) => character.toUpperCase())
}

function SummaryStatusIndicator({ summary }: { summary: NotifySummary }) {
    const { t } = useTranslation()
    const normalizedStatus = normalizeStatus(summary.status)
    const presentation = Object.hasOwn(SUMMARY_STATUS_PRESENTATIONS, normalizedStatus)
        ? SUMMARY_STATUS_PRESENTATIONS[normalizedStatus]
        : undefined
    const statusLabel = presentation
        ? t(presentation.labelKey)
        : normalizedStatus
            ? humanizeStatus(normalizedStatus)
            : t('session.summary.label')

    return (
        <span
            data-testid="notify-summary-status"
            aria-label={statusLabel}
            className={`inline-flex shrink-0 items-center text-xs leading-5 text-[var(--app-hint)] ${presentation?.marker === 'check' ? 'h-5 w-4 justify-center' : 'gap-1.5'}`}
        >
            {presentation?.marker === 'check' ? (
                <span aria-hidden="true">
                    <CheckIcon className={`block h-4 w-4 ${presentation.markerClassName}`} />
                </span>
            ) : (
                <>
                    <span
                        aria-hidden="true"
                        className={`h-1.5 w-1.5 -translate-y-px rounded-full ${presentation?.markerClassName ?? 'bg-[var(--app-hint)]'}`}
                    />
                    <span>{statusLabel}</span>
                </>
            )}
        </span>
    )
}

export function NotifySummaryFooter({ summary }: { summary: NotifySummary }) {
    const { t } = useTranslation()
    const summaryText = summary.summary?.trim() ?? ''
    const actionText = summary.action?.trim() ?? ''

    if (!summaryText && !actionText && !summary.status?.trim()) return null

    return (
        <div
            role="status"
            aria-label={t('session.summary.ariaLabel')}
            data-testid="notify-summary-footer"
            className="mt-2 grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-start gap-x-2 gap-y-0.5 border-t border-[var(--app-divider)] pt-2"
        >
            <SummaryStatusIndicator summary={summary} />
            {summaryText ? (
                <span className="min-w-0 break-words text-sm leading-5 text-[var(--app-fg)]">
                    {summaryText}
                </span>
            ) : null}
            {actionText && actionText !== summaryText ? (
                <>
                    <span className="col-start-1 inline-flex h-5 w-4 items-center justify-center text-xs leading-none text-[var(--app-hint)]">
                        <span aria-hidden="true">→</span>
                    </span>
                    <span className="col-start-2 min-w-0 break-words text-xs leading-5 text-[var(--app-hint)]">
                        {actionText}
                    </span>
                </>
            ) : null}
        </div>
    )
}

type SourceAwareTextMessagePartProps = TextMessagePartProps & {
    fragmentId?: string
    sourceMessageId?: string
    sourceMessageIds?: string[]
}

type SearchSourceMarker = { id?: string; ids?: string[] }

function withSearchSourceMarker(source: SearchSourceMarker, content: ReactNode): ReactNode {
    if (!source.id || content === null || content === undefined) return content
    return (
        <div
            data-hapi-source-message-id={source.id}
            // Every id this part was built from, so a hit on a later row (for
            // example the terminal snapshot of a stream that kept both rows)
            // anchors to this part instead of the group-wide marker.
            data-hapi-source-part-message-ids={
                source.ids && source.ids.length > 0 ? source.ids.join(' ') : undefined
            }
        >
            {content}
        </div>
    )
}

// Seed a remounted part with what was actually painted. Smooth only the
// suffix, keeping the full Markdown document together for parsing.
function FragmentMarkdown({ fragment, smooth }: { fragment: FragmentState; smooth: boolean }) {
    const part = useMessagePartText()
    const [prefix] = useState(() => fragment.displayedText ?? '')
    const retained = part.text.startsWith(prefix) ? prefix : ''
    const suffix = useSmooth({ ...part, text: part.text.slice(retained.length) }, smooth)
    const text = retained + suffix.text
    useLayoutEffect(() => { fragment.displayedText = text }, [fragment, text])
    return <MarkdownText smooth={false} text={text} />
}

/** Render the machine footer as a compact row when display is on; otherwise strip it. */
export const NotifySummaryText: TextMessagePartComponent = (props) => {
    const { text, status } = props
    const sourceMessageId = (props as SourceAwareTextMessagePartProps).sourceMessageId
    const sourceMessageIds = (props as SourceAwareTextMessagePartProps).sourceMessageIds
    const searchSource: SearchSourceMarker = { id: sourceMessageId, ids: sourceMessageIds }
    const showInChat = useSessionSummaryInChat()
    const completedTextRef = useRef<string | null>(null)
    const previousTextRef = useRef(text)
    const runStartedWithRunningRef = useRef(status.type === 'running')
    const hasTextChangedDuringRunRef = useRef(false)

    // The runtime keeps already-materialized history complete while a session
    // is being resumed or a new turn is waiting for its first assistant block.
    // Once this part is actually running, keep assistant-ui's typewriter
    // enabled from its first paint. A status-only complete -> running change
    // with unchanged text is still treated as hydration, not new output.
    if (status.type !== 'running') {
        runStartedWithRunningRef.current = false
        hasTextChangedDuringRunRef.current = false
    } else if (
        text !== previousTextRef.current
    ) {
        hasTextChangedDuringRunRef.current = true
    }
    const { fragmentId } = props as SourceAwareTextMessagePartProps
    const fragment = useAuiState(s => fragmentId
        ? (s.thread.extras as HappyRuntimeExtras | undefined)?.fragments?.get(fragmentId)
        : undefined)
    const smooth = status.type === 'running'
        && (runStartedWithRunningRef.current || hasTextChangedDuringRunRef.current)
    const markdown = fragment
        ? <FragmentMarkdown key={fragmentId} fragment={fragment} smooth={smooth} />
        : <MarkdownText smooth={smooth} />

    previousTextRef.current = text

    // A new send can temporarily mark the previous response running. Preserve
    // its completed presentation until its text changes; a genuinely streaming
    // part must still wait for completion before becoming a summary.
    if (status.type === 'complete') {
        completedTextRef.current = text
    } else if (text !== completedTextRef.current) {
        completedTextRef.current = null
    }

    if (!showInChat) {
        const stripped = stripNotifySummaryFooter(text)
        if (!stripped) return null
        if (stripped === text) return withSearchSourceMarker(searchSource, markdown)
        return withSearchSourceMarker(searchSource, <MarkdownRenderer content={stripped} />)
    }

    if (status.type !== 'complete' && !(status.type === 'running' && completedTextRef.current === text)) {
        return withSearchSourceMarker(searchSource, markdown)
    }

    const display = splitNotifySummary(text)
    if (!display) {
        // No summary to show, but a near-miss footer still has to be hidden.
        const stripped = stripNotifySummaryFooter(text)
        if (stripped === text) return withSearchSourceMarker(searchSource, markdown)
        if (!stripped) return null
        return withSearchSourceMarker(searchSource, <MarkdownRenderer content={stripped} />)
    }

    const hasDisplayableSummary = Boolean(
        display.summary.summary?.trim()
        || display.summary.action?.trim()
        || display.summary.status?.trim()
    )
    if (!hasDisplayableSummary) {
        if (!display.visibleText) return null
        return withSearchSourceMarker(searchSource, <MarkdownRenderer content={display.visibleText} />)
    }

    return withSearchSourceMarker(searchSource, (
        <>
            {display.visibleText ? <MarkdownRenderer content={display.visibleText} /> : null}
            <NotifySummaryFooter summary={display.summary} />
        </>
    ))
}
