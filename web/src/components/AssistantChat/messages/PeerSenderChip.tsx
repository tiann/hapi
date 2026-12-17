import { useNavigate } from '@tanstack/react-router'
import { useOptionalHappyChatContext } from '@/components/AssistantChat/context'
import { useSessions } from '@/hooks/queries/useSessions'
import {
    SESSION_MENTION_CHIP_CLASSNAME,
    formatSessionMentionChipLabel,
} from '@/lib/sessionMentionChip'
import { formatSessionMentionTooltip } from '@/lib/sessionReference'
import { getSessionTitle } from '@/lib/sessionTitle'
import { useTranslation } from '@/lib/use-translation'
import { cn } from '@/lib/utils'

export type PeerSenderChipProps = {
    sourceSessionId?: string | null
    sourceName?: string | null
}

/**
 * Peer-delivery sender identity — same `@title` chip chrome as rich-composer
 * session mentions so "who sent this" matches @ referencing (#1203).
 *
 * `sourceName` is the delivery-time snapshot from hub meta; when the source
 * session is still in the list we prefer navigating, otherwise render a
 * non-link chip (deleted / inaccessible source).
 */
export function PeerSenderChip({ sourceSessionId, sourceName }: PeerSenderChipProps) {
    const navigate = useNavigate()
    const { t } = useTranslation()
    const chatCtx = useOptionalHappyChatContext()
    const { sessions } = useSessions(chatCtx?.api ?? null)
    const id = sourceSessionId?.trim() || ''
    const liveSession = id ? sessions.find((session) => session.id === id) : undefined
    const title = sourceName?.trim() || (liveSession ? getSessionTitle(liveSession) : '')

    if (!id) {
        return (
            <span
                className={cn(SESSION_MENTION_CHIP_CLASSNAME, 'min-w-0 truncate text-[var(--app-hint)]')}
                data-hapi-peer-delivery="true"
                data-hapi-peer-unknown="true"
                title={t('message.peerFromUnknown')}
            >
                {t('message.peerUnknownChip')}
            </span>
        )
    }

    const label = formatSessionMentionChipLabel(title, id)
    const tip = formatSessionMentionTooltip(null, title, id)
    // Prefer live list titles when present; always keep the chip navigable.
    // /sessions/$id follows hub merge redirects (FOLLOW_SESSION_REDIRECTS_HEADER
    // on the web client), so a merged-away sender id still opens the survivor.
    const sourceGoneFromList = sessions.length > 0 && !liveSession

    return (
        <button
            type="button"
            className={cn(SESSION_MENTION_CHIP_CLASSNAME, 'min-w-0 truncate')}
            data-hapi-peer-delivery="true"
            data-session-id={id}
            data-session-title={title || undefined}
            data-hapi-peer-source-gone={sourceGoneFromList ? 'true' : undefined}
            aria-label={tip.ariaLabel}
            title={tip.lines.join('\n')}
            onClick={() => {
                void navigate({
                    to: '/sessions/$sessionId',
                    params: { sessionId: id },
                })
            }}
        >
            {label}
        </button>
    )
}
