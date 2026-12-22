import { useId } from 'react'
import type { ExternalRef, GithubPrExternalRef } from '@/types/api'
import {
    DEFAULT_PR_CHIP_DISPLAY,
    formatGithubPrChipLabel,
    getPrimaryGithubPrRef,
    resolveGithubPrChipDisplay,
    type PrChipDisplayProfile,
    type PrChipTone,
    type ResolvedPrChipDisplay
} from '@hapi/protocol'
import { cn } from '@/lib/utils'
import { formatRelativeTime } from '@/lib/relativeTime'
import { useTranslation } from '@/lib/use-translation'
import { HoverTooltip, SESSION_ROW_TOOLTIP_FOCUS_CLASS } from '@/components/HoverTooltip'
import { useMinuteTick } from '@/hooks/useMinuteTick'

type TFunc = (key: string, params?: Record<string, string | number>) => string

/** Built-in forge labels from DEFAULT_PR_CHIP_DISPLAY → i18n keys. Estate labels pass through. */
const DEFAULT_PR_STATUS_LABEL_KEYS: Readonly<Record<string, string>> = {
    'merged': 'session.item.prStatus.merged',
    'closed': 'session.item.prStatus.closed',
    'draft': 'session.item.prStatus.draft',
    'checks failed': 'session.item.prStatus.checksFailed',
    'conflicts': 'session.item.prStatus.conflicts',
    'merge blocked': 'session.item.prStatus.mergeBlocked',
    'checks running': 'session.item.prStatus.checksRunning',
    'unstable': 'session.item.prStatus.unstable',
    'behind base': 'session.item.prStatus.behindBase',
    'ready to merge': 'session.item.prStatus.readyToMerge',
    'mergeable': 'session.item.prStatus.mergeable',
    'checks passed': 'session.item.prStatus.checksPassed',
}

function localizePrStatusLabel(label: string | undefined, t: TFunc): string | undefined {
    if (!label) return undefined
    const key = DEFAULT_PR_STATUS_LABEL_KEYS[label]
    return key ? t(key) : label
}

export type SessionPrChipProps = {
    refs: readonly ExternalRef[] | null | undefined
    className?: string
    /** Injectable clock for tests (ms since epoch). */
    nowMs?: number
    /** Estate-overridable display profile (from GET /api/features). */
    displayProfile?: PrChipDisplayProfile
    /**
     * When false, render a non-interactive glyph (for nesting inside a row
     * `<button>`). The session action menu still carries the GitHub link.
     */
    interactive?: boolean
}

export { formatGithubPrChipLabel, resolveGithubPrChipDisplay }

function toneClass(tone: PrChipTone | undefined): string {
    switch (tone) {
        case 'ok':
            return 'border-emerald-500/40 text-emerald-700 dark:text-emerald-300'
        case 'needs_work':
            return 'border-amber-500/50 text-amber-800 dark:text-amber-200'
        case 'pending':
            return 'border-sky-500/40 text-sky-700 dark:text-sky-300'
        case 'merged':
            return 'border-violet-500/40 text-violet-700 dark:text-violet-300'
        case 'unknown':
            return 'border-dashed border-[var(--app-border)] text-[var(--app-muted-fg)]'
        case 'muted':
            return 'border-[var(--app-border)] text-[var(--app-muted-fg)]'
        default:
            return 'border-[var(--app-border)] text-[var(--app-link)]'
    }
}

/**
 * Glyph + status body shared by chip tooltip and session action menus.
 * Tooltip uses `formatGithubPrChipTitle`; menus render glyph separately then body.
 */
export function formatGithubPrChipDetailParts(
    ref: GithubPrExternalRef,
    display: ResolvedPrChipDisplay,
    t: TFunc
): { glyph: string; detail: string } {
    const glyph = formatGithubPrChipLabel(ref, display)
    const identity = `${ref.repo}#${ref.number}`
    if (!display.hasSnapshot) return { glyph, detail: identity }
    const relative = typeof ref.statusCheckedAt === 'number'
        ? formatRelativeTime(ref.statusCheckedAt, t)
        : null
    const checked = relative
        ? ` · ${t('session.item.prChecked', { time: relative })}`
        : ''
    const staleNote = display.stale ? ` · ${t('session.item.prStale')}` : ''
    const shown = localizePrStatusLabel(display.label, t)
        ?? display.label
        ?? ref.estateCode
        ?? t('session.item.prLinked')
    const action = !display.stale && display.action ? ` — ${display.action}` : ''
    return { glyph, detail: `${identity} · ${shown}${checked}${staleNote}${action}` }
}

/** Same string as chip mouseover tooltip: `glyph owner/repo#N · status…`. */
export function formatGithubPrChipTitle(
    ref: GithubPrExternalRef,
    display: ResolvedPrChipDisplay,
    t: TFunc
): string {
    const { glyph, detail } = formatGithubPrChipDetailParts(ref, display, t)
    return `${glyph} ${detail}`
}

/**
 * Compact primary GitHub PR chip for session list rows.
 * Glyph stays compact; mouseover/focus on *this chip* reveals the same
 * detail string as the session action menu (emoji + status explanation).
 */
export function SessionPrChip(props: SessionPrChipProps) {
    const { t } = useTranslation()
    const tooltipId = useId()
    const clockTick = useMinuteTick(props.nowMs === undefined)
    void clockTick
    const nowMs = props.nowMs ?? Date.now()
    const profile = props.displayProfile ?? DEFAULT_PR_CHIP_DISPLAY

    const primary = getPrimaryGithubPrRef(props.refs)
    if (!primary) return null

    const display = resolveGithubPrChipDisplay(primary, profile, nowMs)
    const glyph = formatGithubPrChipLabel(primary, display)
    const detail = formatGithubPrChipTitle(primary, display, t)
    const interactive = props.interactive !== false
    const chipClassName = cn(
        'inline-flex min-w-0 max-w-full items-center justify-center rounded-md border',
        'bg-[var(--app-subtle-bg)] px-1 py-0.5 text-[12px] font-medium leading-none',
        interactive ? 'hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]' : null,
        toneClass(display.tone)
    )
    // Keep `#N` readable when a wide status glyph forces the 40% cap.
    const numberMatch = glyph.match(/^(.*?)(#\d+)$/)
    const chipPrefix = numberMatch?.[1] ?? glyph
    const chipNumber = numberMatch?.[2] ?? ''
    const chipChildren = chipNumber ? (
        <>
            <span className="min-w-0 truncate">{chipPrefix}</span>
            <span className="shrink-0">{chipNumber}</span>
        </>
    ) : glyph
    const localizedStatus = localizePrStatusLabel(display.label, t)
    const chipLabel = localizedStatus
        ? t('session.item.prChipWithStatus', {
            number: primary.number,
            status: localizedStatus
        })
        : t('session.item.prChip', { number: primary.number })

    const chip = interactive ? (
        <a
            href={primary.url}
            target="_blank"
            rel="noopener noreferrer"
            data-testid="session-pr-chip"
            data-pr-tone={display.tone ?? 'unset'}
            data-pr-stale={display.stale ? '1' : '0'}
            aria-describedby={tooltipId}
            title={detail}
            aria-label={chipLabel}
            onClick={(event) => event.stopPropagation()}
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
            className={chipClassName}
        >
            {chipChildren}
        </a>
    ) : (
        <span
            data-testid="session-pr-chip"
            data-pr-tone={display.tone ?? 'unset'}
            data-pr-stale={display.stale ? '1' : '0'}
            aria-describedby={tooltipId}
            title={detail}
            className="inline-flex min-w-0 max-w-full"
        >
            <span aria-hidden="true" className={chipClassName}>{chipChildren}</span>
            <span className="sr-only">{`${chipLabel}. ${detail}`}</span>
        </span>
    )

    return (
        <HoverTooltip
            id={tooltipId}
            side="bottom"
            align="end"
            // Isolate hover to the chip — not the whole session row.
            hoverGroup="help"
            revealOnParentFocusClass={
                interactive ? undefined : SESSION_ROW_TOOLTIP_FOCUS_CLASS
            }
            className={cn('relative z-20 min-w-0 max-w-full overflow-visible', props.className)}
            tooltipClassName="max-w-[18rem] whitespace-normal"
            target={chip}
        >
            <span className="block font-medium">{detail}</span>
        </HoverTooltip>
    )
}
