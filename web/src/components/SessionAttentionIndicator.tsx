import { useRef, type ReactNode } from 'react'
import type { PendingRequest, SessionSummary } from '@/types/api'
import type { SessionAttention } from '@/lib/sessionAttention'
import { getSessionAttentionLabelKey } from '@/lib/sessionAttention'
import { useTranslation } from '@/lib/use-translation'
import { useLowRateAnimation } from '@/hooks/useLowRateAnimation'
import { HoverTooltip, SESSION_ROW_TOOLTIP_FOCUS_CLASS } from '@/components/HoverTooltip'
import { HandIcon, LoaderIcon, MessageIcon } from '@/components/icons'

/**
 * Pending-request symbol: amber hand (permission) or bubble (input). Symbols,
 * not dots, so the row's presence badge stays its only dot.
 */
export function SessionRequestIcon(props: { kind: 'permission' | 'input'; label?: string; requestId?: string }) {
    const Icon = props.kind === 'permission' ? HandIcon : MessageIcon
    return (
        <span
            className="inline-flex shrink-0 text-[var(--app-badge-warning-text)]"
            title={props.label}
            aria-label={props.label}
            data-session-pending-request-id={props.requestId}
        >
            <Icon className="h-3.5 w-3.5" />
        </span>
    )
}

/** Row spinner: green while a turn runs, blue while only background work runs. */
export function SessionSpinner(props: { background?: boolean }) {
    const color = props.background ? 'text-blue-400' : 'text-[var(--app-badge-success-text)]'
    const ref = useRef<SVGSVGElement | null>(null)
    // Rotation comes from the shared low-rate ticker, not a CSS animation.
    useLowRateAnimation(ref, 'spin')
    return <LoaderIcon ref={ref} className={`h-3.5 w-3.5 shrink-0 ${color}`} />
}

/**
 * Visible attention symbol (or a caller-provided `target`, e.g. the row's
 * agent icon) + hover tooltip explaining the indicator.
 *
 * The tooltip body composes from `summary.pendingRequests` (capped oldest-first;
 * see `PENDING_REQUEST_SUMMARY_CAP` in `@hapi/protocol`) for permission / input
 * attention; from counts and timestamps for background / unread.
 */
export function SessionAttentionIndicator(props: {
    attention: SessionAttention
    summary: SessionSummary
    label: string
    tooltipId: string
    target?: ReactNode
    pendingRequestId?: string
    /** When false, row keyboard focus does not reveal this bubble. */
    keyboardReveal?: boolean
}) {
    const { t } = useTranslation()
    const kind = props.attention.kind
    const dot = props.target ?? (kind === 'background' ? (
        <SessionSpinner background />
    ) : kind === 'unread' ? (
        <span className="inline-flex h-2 w-2 shrink-0 rounded-full bg-[var(--app-link)]" />
    ) : (
        <SessionRequestIcon kind={kind} requestId={props.pendingRequestId} />
    ))

    return (
        <HoverTooltip
            id={props.tooltipId}
            target={dot}
            side="bottom"
            align={kind === 'background' ? 'start' : 'end'}
            className="shrink-0"
            revealOnParentFocusClass={props.keyboardReveal === false ? undefined : SESSION_ROW_TOOLTIP_FOCUS_CLASS}
        >
            <AttentionTooltipBody
                attention={props.attention}
                summary={props.summary}
                label={props.label}
                t={t}
            />
        </HoverTooltip>
    )
}

export function AttentionTooltipBody(props: {
    attention: SessionAttention
    summary: SessionSummary
    label: string
    t: (key: string, params?: Record<string, string | number>) => string
    /**
     * Drop the "Approve:" / "Reply to:" lead when the label already names the
     * ask (combined keyboard bubble — vertical budget is tight).
     */
    compact?: boolean
}) {
    const { attention, summary, label, t, compact = false } = props
    return (
        <span className="block">
            <span className="block font-medium">{label}</span>
            <AttentionTooltipDetail
                attention={attention}
                summary={summary}
                t={t}
                omitLead={compact}
            />
        </span>
    )
}

function AttentionTooltipDetail(props: {
    attention: SessionAttention
    summary: SessionSummary
    t: (key: string, params?: Record<string, string | number>) => string
    omitLead?: boolean
}) {
    const { attention, summary, t, omitLead = false } = props

    if (attention.kind === 'permission' || attention.kind === 'input') {
        const wantedKind = attention.kind
        const items = (summary.pendingRequests ?? [])
            .filter((req): req is PendingRequest => req.kind === wantedKind)
        if (items.length === 0) {
            return null
        }
        // Overflow is only knowable per-kind when all pending requests in the
        // session share that kind — otherwise `pendingRequestsCount` mixes the
        // counts of both kinds. Suppress the "+N more" hint in the mixed case
        // rather than report a wrong number.
        const kinds = summary.pendingRequestKinds ?? []
        const onlyThisKind = kinds.length === 1 && kinds[0] === wantedKind
        const overflow = onlyThisKind
            ? Math.max(0, (summary.pendingRequestsCount ?? items.length) - items.length)
            : 0
        const bodyKey = wantedKind === 'permission'
            ? 'session.tooltip.permission.body'
            : 'session.tooltip.input.body'
        return (
            <span className="block mt-1">
                {omitLead ? null : (
                    <span className="block text-[var(--app-hint)]">{t(bodyKey)}</span>
                )}
                <ul className={omitLead ? 'list-disc pl-4' : 'mt-0.5 list-disc pl-4'}>
                    {items.map(req => (
                        <li key={req.id} className="font-mono text-[11px] break-all">
                            {req.tool}
                        </li>
                    ))}
                </ul>
                {overflow > 0 ? (
                    <span className="mt-0.5 block text-[var(--app-hint)]">
                        {t('session.tooltip.moreCount', { count: overflow })}
                    </span>
                ) : null}
            </span>
        )
    }

    if (attention.kind === 'background') {
        const count = summary.backgroundTaskCount ?? 0
        if (count <= 0) return null
        const key = count === 1
            ? 'session.tooltip.background.count.one'
            : 'session.tooltip.background.count.other'
        return (
            <span className="mt-1 block text-[var(--app-hint)]">
                {t(key, { count })}
            </span>
        )
    }

    // 'unread' deliberately has no body: the relative-time pill is already
    // rendered in the session row, so a tooltip body would just duplicate it.
    return null
}

export function getAttentionLabel(
    attention: SessionAttention,
    t: (key: string) => string
): string {
    return t(getSessionAttentionLabelKey(attention))
}
