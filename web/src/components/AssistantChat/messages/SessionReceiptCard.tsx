import { useState } from 'react'
import type { ParsedSessionReceipt } from '@hapi/protocol'
import { SessionPathAnchor } from '@/components/assistant-ui/markdown-text'
import { MarkdownRenderer } from '@/components/MarkdownRenderer'
import { OtherSessionContentScope, useOptionalHappyChatContext } from '@/components/AssistantChat/context'
import { useSessions } from '@/hooks/queries/useSessions'
import { MessageTimestamp } from '@/components/AssistantChat/messages/MessageTimestamp'
import { useTranslation } from '@/lib/use-translation'

/** Longer replies start folded: the agent usually sums them up right below. */
function isLongReply(text: string): boolean {
    return text.length > 600 || text.split('\n').length > 10
}

/** A peer's reply the hub posted into this session (`[hapi receipt]`). */
export function SessionReceiptCard({ receipt }: { receipt: ParsedSessionReceipt }) {
    const { t } = useTranslation()
    // The list the chat already keeps; a card scrolling into view must not fetch it again.
    const { sessions } = useSessions(useOptionalHappyChatContext()?.api ?? null, { enabled: false })
    const workspacePath = sessions.find((session) => session.id === receipt.childSessionId)?.metadata?.path ?? null
    const [expanded, setExpanded] = useState(false)
    const latest = receipt.replies.at(-1)
    const earlier = receipt.replies.slice(0, -1)
    const collapsible = latest !== undefined && isLongReply(latest.text)
    const truncatedNote = <p className="mt-1 text-xs text-[var(--app-hint)]">{t('chat.receipt.truncated')}</p>

    return (
        <section
            aria-label={t('chat.receipt.label', { name: receipt.childName })}
            className="max-w-[92%] rounded-lg border border-[var(--app-border)] bg-[var(--app-subtle-bg)] px-3 py-2 text-left"
        >
            <div className="flex items-baseline gap-2 text-xs text-[var(--app-hint)]">
                <span className="shrink-0" aria-hidden="true">↩</span>
                <span className="min-w-0 flex-1 truncate" title={receipt.childName}>
                    <SessionPathAnchor targetSessionId={receipt.childSessionId}>{receipt.childName}</SessionPathAnchor>
                </span>
                {receipt.covers > 1 ? <span className="shrink-0">{t('chat.receipt.covers', { n: receipt.covers })}</span> : null}
                <MessageTimestamp className="shrink-0 text-[10px]" />
            </div>
            {receipt.unanswered.map((outcome, index) => (
                <p key={index} className="mt-1 text-xs text-[var(--app-hint)]">
                    {outcome.type === 'died'
                        ? t('chat.receipt.died', { reason: outcome.reason })
                        : t(outcome.type === 'canceled' ? 'chat.receipt.canceled' : 'chat.receipt.noReply')}
                </p>
            ))}
            <OtherSessionContentScope sessionId={receipt.childSessionId} workspacePath={workspacePath}>
                {earlier.length > 0 ? (
                    <details className="mt-1.5 text-xs text-[var(--app-hint)]">
                        <summary className="cursor-pointer">{t('chat.receipt.earlier', { n: earlier.length })}</summary>
                        {earlier.map((reply, index) => (
                            <div key={index} className="mt-1.5 min-w-0 border-l-2 border-[var(--app-border)] pl-2 text-sm">
                                <MarkdownRenderer standalone content={reply.text} />
                                {reply.truncated ? truncatedNote : null}
                            </div>
                        ))}
                    </details>
                ) : null}
                {latest !== undefined ? (
                    <>
                        {/* A search match or a link reached with the keyboard opens the preview, so neither stays hidden. */}
                        <div
                            data-hapi-collapsible={collapsible ? 'true' : undefined}
                            className={`mt-1.5 min-w-0 text-sm ${collapsible && !expanded ? 'max-h-40 overflow-hidden [mask-image:linear-gradient(to_bottom,black_65%,transparent)] has-[[data-hapi-source-search-match],:focus-visible]:max-h-none has-[[data-hapi-source-search-match],:focus-visible]:[mask-image:none]' : ''}`}
                        >
                            <MarkdownRenderer standalone content={latest.text} />
                            {latest.truncated ? truncatedNote : null}
                        </div>
                        {collapsible ? (
                            <button
                                type="button"
                                aria-expanded={expanded}
                                onClick={() => setExpanded((value) => !value)}
                                className="mt-1 text-xs text-[var(--app-hint)] underline underline-offset-2"
                            >
                                {t(expanded ? 'chat.longMessage.showLess' : 'chat.longMessage.showMore')}
                            </button>
                        ) : null}
                    </>
                ) : null}
            </OtherSessionContentScope>
        </section>
    )
}
