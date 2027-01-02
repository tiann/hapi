import { canArchiveSession } from '@hapi/protocol/sessionLifecycle'
import { createContext, Fragment, memo, startTransition, useCallback, useContext, useEffect, useEffectEvent, useId, useLayoutEffect, useMemo, useReducer, useRef, useState, type ComponentProps, type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject } from 'react'
import { flushSync } from 'react-dom'
import * as Popover from '@radix-ui/react-popover'
import { SessionListScrollAnchor } from './SessionListScrollAnchor'
import type { SessionContentSearchResponse, SessionSummary } from '@/types/api'
import { apiErrorMessage, type ApiClient } from '@/api/client'
import { collectGroupMembers, layoutSessionGroups, summarizeGroupMembers } from '@/lib/sessionGroups'
import { canDissolveGroup, DissolveGroupDialog, hasUnconfirmedDissolve } from '@/components/DissolveGroupDialog'
import {
    buildSessionSearchScoreIndex,
    compareSessionsBySearchRelevance,
    rankSessionGroupsBySearchRelevance,
    sessionMatchesQuery,
    sortSessionsBySearchRelevance,
} from '@/lib/sessionListSearch'
import { useLongPress } from '@/hooks/useLongPress'
import { useLowRateAnimation } from '@/hooks/useLowRateAnimation'
import { usePlatform } from '@/hooks/usePlatform'
import type { MachineListState } from '@/hooks/queries/useMachines'
import {
    archiveToastId, sessionArchiveMutationKey, sessionPinMutationKey,
    sessionReopenMutationPrefix, useSessionActions
} from '@/hooks/mutations/useSessionActions'
import { useIsMutating, useMutationState, useQueryClient } from '@tanstack/react-query'
import { SessionActionMenu } from '@/components/SessionActionMenu'
import { MoveToGroupDialog } from '@/components/MoveToGroupDialog'
import { SessionExportDialog } from '@/components/SessionExportDialog'
import { RenameSessionDialog } from '@/components/RenameSessionDialog'
import { LinkPrDialog } from '@/components/LinkPrDialog'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { ArchiveSessionDialog } from '@/components/ArchiveSessionDialog'
import { DeleteSessionDialog } from '@/components/DeleteSessionDialog'
import { ProjectGroupRow } from '@/components/ProjectGroupRow'
import { ArchiveIcon, CheckIcon, CopyIcon, InfoIcon, LoaderIcon, MarkAllReadIcon, MinusCircleIcon, PinOffIcon } from '@/components/icons'
import { useFue } from '@/lib/use-fue'
import { FueCallout, FueDot } from '@/components/Fue'
import { safeCopyToClipboard } from '@/lib/clipboard'
import { isChatShortcutEvent, isGlobalChatShortcutInScope, matchesSessionSearchShortcut } from '@/lib/chatShortcuts'
import { queryKeys } from '@/lib/query-keys'

function PinnedSectionIcon(props: { className?: string }) {
    return (
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor" className={props.className} aria-hidden="true">
            <path d="M12 17v5" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" />
            <path d="M5 17h14" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" />
            <path d="M7 4V2h10v2l-2 5v4l2 2H7l2-2V9Z" />
        </svg>
    )
}

function MoreHorizontalIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
            aria-hidden="true"
        >
            <circle cx="5" cy="12" r="1.5" fill="currentColor" stroke="none" />
            <circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none" />
            <circle cx="19" cy="12" r="1.5" fill="currentColor" stroke="none" />
        </svg>
    )
}

/**
 * Small status dot whose pulse (when enabled) comes from the shared low-rate
 * ticker rather than a running CSS animation. `className` carries size/color.
 */
function LowRatePulseDot({ pulse, className }: { pulse: boolean; className: string }) {
    const ref = useRef<HTMLSpanElement | null>(null)
    useLowRateAnimation(ref, 'pulse', pulse)
    return <span ref={ref} className={className} aria-hidden="true" />
}

/** Narrow-header overflow for shed secondary actions (tiann/hapi#2039). */
function SessionListHeaderOverflow(props: { children: ReactNode }) {
    const { t } = useTranslation()
    return (
        <Popover.Root>
            <Popover.Trigger asChild>
                <button
                    type="button"
                    data-testid="session-list-header-overflow"
                    className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--app-hint)] transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"
                    title={t('sessions.toolbar.more')}
                    aria-label={t('sessions.toolbar.more')}
                >
                    <MoreHorizontalIcon className="h-5 w-5" />
                </button>
            </Popover.Trigger>
            <Popover.Portal>
                <Popover.Content
                    align="end"
                    sideOffset={6}
                    className="z-50 flex max-w-[min(100vw-1rem,20rem)] flex-wrap items-center justify-end gap-1 rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] p-1.5 shadow-xl"
                >
                    {props.children}
                </Popover.Content>
            </Popover.Portal>
        </Popover.Root>
    )
}
import { cn } from '@/lib/utils'
import { useTranslation } from '@/lib/use-translation'
import { DEFAULT_SESSION_PREVIEW_LIMIT, useSessionPreviewLimit } from '@/hooks/useSessionPreviewLimit'
import { useSessionListStatusMode } from '@/hooks/useSessionListStatusMode'
import { DEFAULT_SESSION_LIST_VIEW, useSessionListView, type SessionListView } from '@/hooks/useSessionListView'
import { SessionListViewMenu } from '@/components/SessionListViewMenu'
import { useKeepUnreadSessionsVisible } from '@/hooks/useKeepUnreadSessionsVisible'
import {
    usePinInProgressSessions,
    type PinInProgressMode
} from '@/hooks/usePinInProgressSessions'
import {
    hasAgentForegroundWork,
    hasRunningAttachedJob,
    hasInProgressJobSession,
    hasUnarchivedJob,
} from '@/lib/sessionInProgress'
import {
    BLOCKED_ALERT_PULSE_MS,
    useBlockedAlertMode,
    type BlockedAlertMode
} from '@/hooks/useBlockedAlertMode'
import { playBlockedAlertSound, unlockBlockedAlertAudioContext } from '@/lib/blockedAlertSound'
import {
    BLOCKED_NOTIFY_STALE_MS,
    compareDescWithKeyTiebreak,
    compareSessionsByOrderKeyDesc
} from '@hapi/protocol'
import { createSessionComparator, getSessionSortKey } from '@/lib/sessionListOrder'
import {
    classifySessionAttention,
    getSessionBlockedLabelKey,
    getSessionBlockedState,
    sessionBlockedIsError,
    sessionIsBlocked,
    isSessionUnreadInList
} from '@/lib/sessionAttention'
import {
    getSessionLastSeenAt,
    getSessionLastSeenSnapshot,
    getSessionManualUnreadAt,
    getUnreadSessionCount,
    markAllSessionsSeen,
    useSessionLastSeenVersion
} from '@/lib/sessionLastSeen'
import { useSessionRowTooltipIds } from '@/components/HoverTooltip'
import { reopenErrorFeedback } from '@/lib/reopenError'
import { resolveCursorReopenGate } from '@/lib/sessionResume'
import { getSessionTitle, hasSessionTitleSignal } from '@/lib/sessionTitle'
import { isMentionableSession, SESSION_MENTION_DRAG_MIME } from '@/lib/sessionReference'
import { getWorktreeSessionLabel } from '@/lib/sessionWorktreeLabel'
import {
    disambiguateProjectGroupTitles,
    getSessionProjectLabel,
    getSessionProjectPath
} from '@/lib/sessionProjectLabel'
import { retargetSharePendingTransfer } from '@/lib/sharePendingState'
import type { Machine } from '@/types/api'
import { getMachinePlatform, presentMachineHealth } from '@/lib/machineHealth'
import { MachineFilterBar, MachineSummaryRow } from '@/components/MachineFilterBar'
import { useSessionListMachineFilter } from '@/hooks/useSessionListMachineFilter'
import { useForkFlow } from '@/hooks/useForkFlow'
import { ForkPreviewDialog } from '@/components/AssistantChat/ForkPreviewDialog'
import { useTransientScrollbar } from '@/hooks/useTransientScrollbar'
import { useCursorChatStoreStatus } from '@/hooks/queries/useCursorChatStoreStatus'
import { useFeatures, type FeaturesResponse } from '@/hooks/queries/useFeatures'
import { useMinuteTick } from '@/hooks/useMinuteTick'
import { SessionRowSummary } from '@/components/SessionRowSummary'
import {
    DEFAULT_PR_CHIP_DISPLAY,
    getArchivedFork,
    getPrimaryGithubPrRef,
    getSessionListFork,
    isMachineScopedNativeIdField,
    resolveGithubPrChipDisplay
} from '@hapi/protocol'
import { formatGithubPrChipDetailParts, SessionPrChip } from '@/components/SessionPrChip'
import { useScratchlistSessionIds } from '@/hooks/queries/useScratchlistSessionIds'
import { CalendarIcon, formatDateValue, parseLocalDate, SessionDateRangePicker } from '@/components/SessionDateFilter'
import { UnblockReasonDialog } from '@/components/UnblockReasonDialog'
import { Spinner } from '@/components/Spinner'
import { composerDraftWasHandedOff, transferComposerDraftThenNavigate } from '@/lib/composer-draft-transfer'
import { useAddToast } from '@/lib/toast-context'
import {
    shedToolbarSlots,
    toolbarActionBudget,
    TOOLBAR_GAP_PX,
    TOOLBAR_ICON_PX,
    TOOLBAR_MORE_PX,
    type ToolbarShedSlot
} from '@/components/sessionToolbarShed'

/** Hit targets that must stay visible: icon, clear, calendar. Not the query text. */
function measureSearchChrome(
    search: HTMLElement,
    onMeasurePart?: (el: HTMLElement, width: number) => void
): number {
    const parts = [...search.querySelectorAll<HTMLElement>('[data-toolbar-chrome]')]
    if (parts.length === 0) return search.offsetWidth
    const gap = Number.parseFloat(getComputedStyle(search).columnGap) || 0
    const trigger = search.querySelector('button')
    const triggerStyle = trigger ? getComputedStyle(trigger) : null
    const triggerPad = triggerStyle
        ? (Number.parseFloat(triggerStyle.paddingLeft) || 0) + (Number.parseFloat(triggerStyle.paddingRight) || 0)
        : 0
    let total = 0
    for (const el of parts) {
        const width = el.offsetWidth
        total += width
        onMeasurePart?.(el, width)
    }
    return total + triggerPad + gap * Math.max(0, parts.length - 1)
}

export type SessionToolbarExtra = {
    id: string
    /** Higher sheds into More first. See sessionToolbarShed.ts. */
    keep: number
    node: ReactNode
    widthPx?: number
}

export { getWorktreeSessionLabel } from '@/lib/sessionWorktreeLabel'

type SessionGroup = {
    key: string
    directory: string
    displayName: string
    machineId: string | null
    sessions: SessionSummary[]
    latestOrderAt: number
    hasActiveSession: boolean
    hasPinnedSession: boolean
}

export type SessionSearchMode = 'default' | 'exclude'
const MIN_CONTENT_SEARCH_QUERY_LENGTH = 2
// Longer than the usual pause between two keys, because rendering the list without a transition blocks typing.
const SEARCH_CATCH_UP_LIMIT_MS = 500

const RUNNING_BUCKETS = [
    { key: 'jobs', labelKey: 'session.item.attachedJob', colorClass: 'text-[var(--app-badge-success-text)]', pulse: true },
    { key: 'working', labelKey: 'session.item.running', colorClass: 'text-[var(--app-badge-success-text)]', pulse: true },
    { key: 'pending', labelKey: 'session.item.pending', colorClass: 'text-[var(--app-badge-warning-text)]', pulse: true },
] as const

type RunningBucketKey = (typeof RUNNING_BUCKETS)[number]['key']

/** True when the agent is working or waiting on the operator — not merely connected. */
function hasAgentInProgressActivity(session: SessionSummary): boolean {
    if (!session.active) {
        return false
    }
    return hasAgentForegroundWork(session)
        || (session.pendingRequestsCount ?? 0) > 0
}

export function emptyRunningBuckets(): Record<RunningBucketKey, SessionSummary[]> {
    return { jobs: [], working: [], pending: [] }
}

/**
 * Split sessions into the in-progress / active sub-buckets the pinned sections
 * render. Pure so the bucketing rules stay testable. Quiet connected never
 * floats (#1404); keepalive-idle zombies (#1820) also stay out unless they have
 * agent activity or a running attached job.
 */
export function bucketRunningSessions(
    sessions: SessionSummary[],
    pinInProgressMode: PinInProgressMode,
    compare: (a: SessionSummary, b: SessionSummary) => number = compareSessionsByOrderKeyDesc,
    now = Date.now()
): Record<RunningBucketKey, SessionSummary[]> {
    const buckets = emptyRunningBuckets()
    if (pinInProgressMode === 'off') {
        return buckets
    }
    for (const session of sessions) {
        if (session.globalPinned || session.pinned) {
            continue
        }
        if (!isPinnedInProgressSession(session, pinInProgressMode, now)) {
            continue
        }
        const agentWorking = hasAgentForegroundWork(session)
        const agentPending = session.active
            && (session.pendingRequestsCount ?? 0) > 0
            && !agentWorking
        if (agentWorking) {
            buckets.working.push(session)
        } else if (agentPending) {
            // Operator action outranks the Jobs meter when both apply.
            buckets.pending.push(session)
        } else if (hasRunningAttachedJob(session)) {
            // Outliving job while agent is idle — not foreground "Running".
            buckets.jobs.push(session)
        }
        // Quiet connected never reaches here: isPinnedInProgressSession excludes it.
    }
    for (const key of Object.keys(buckets) as RunningBucketKey[]) {
        buckets[key].sort(compare)
    }
    return buckets
}

/**
 * `bucketRunningSessions` for a list with session groups. A group floats as
 * one: a leader that is quiet itself joins the bucket of its most urgent
 * member, so members never leave their leader to float alone.
 */
export function bucketRunningGroups(
    topLevel: SessionSummary[],
    membersByLeader: ReadonlyMap<string, SessionSummary[]>,
    pinInProgressMode: PinInProgressMode,
    compare: (a: SessionSummary, b: SessionSummary) => number = compareSessionsByOrderKeyDesc,
    now = Date.now()
): Record<RunningBucketKey, SessionSummary[]> {
    const buckets = bucketRunningSessions(topLevel, pinInProgressMode, compare, now)
    if (membersByLeader.size === 0 || pinInProgressMode === 'off') {
        return buckets
    }
    const floating = new Set(Object.values(buckets).flat().map(session => session.id))
    const lifted = new Set<RunningBucketKey>()
    for (const leader of topLevel) {
        const members = membersByLeader.get(leader.id)
        if (!members || floating.has(leader.id) || leader.globalPinned || leader.pinned) {
            continue
        }
        const memberBuckets = bucketRunningSessions(members, pinInProgressMode, compare, now)
        const key = (['pending', 'working', 'jobs'] as const).find(bucket => memberBuckets[bucket].length > 0)
        if (key) {
            buckets[key].push(leader)
            lifted.add(key)
        }
    }
    for (const key of lifted) {
        buckets[key].sort(compare)
    }
    return buckets
}

/**
 * Sessions that float into the pinned In progress section.
 * Mode is a degree: off → jobs (outliving attachedJob) → all (jobs + working + pending).
 * Quiet connected (socket up, not working, not pending) never floats — that is not
 * in-progress work. Storage key `all` is historical; UI copy says Working & pending.
 */
export function isPinnedInProgressSession(
    session: SessionSummary,
    mode: PinInProgressMode,
    now = Date.now()
): boolean {
    if (mode === 'off') {
        return false
    }
    if (mode === 'jobs') {
        return hasInProgressJobSession(session, now)
    }
    return hasInProgressJobSession(session, now) || hasAgentInProgressActivity(session)
}

/**
 * Fires the arrival alert when a session *becomes* blocked (#1717).
 *
 * Keyed on session ids rather than the count, because a count alone cannot
 * tell "one resolved, another arrived" from "nothing happened" — that swap
 * nets to zero and would silently skip the alert on the new blocker.
 *
 * The alert deadline is state, not a timer owned by this effect: the blocked
 * id list churns constantly at fleet scale, and an effect that re-runs would
 * otherwise cancel its own pending clear and leave the counter pulsing
 * forever.
 *
 * `ready` gates the baseline. The router mounts this list with `sessions={[]}`
 * while `/sessions` is in flight, so seeding on the literal first render would
 * make every cold page load read its entire pre-existing backlog as brand new
 * and — in sound mode — buzz at you on every refresh.
 */
function useBlockedArrivalAlert(
    blockedIds: string[],
    mode: BlockedAlertMode,
    ready: boolean
): boolean {
    const [alertUntil, setAlertUntil] = useState(0)
    const [now, setNow] = useState(0)
    const seenRef = useRef<Set<string> | null>(null)

    // A `sound` preference already saved from a previous visit has no
    // enabling click to unlock Web Audio from — the reload itself is not a
    // user gesture. Unlocks from whatever the operator does first instead,
    // then gets out of the way (#1717 cold-review round 35).
    //
    // `pointerdown` alone misses two first-interaction shapes: some
    // browsers only grant the autoplay-unlock gesture on touch RELEASE,
    // not press, and a keyboard-only operator never fires a pointer event
    // at all (#1717 cold-review round 36). `keyup` covers the keyboard
    // case; `pointerup` covers the touch-release case.
    //
    // A touch fires `pointerdown` before `pointerup`. Stopping on the
    // FIRST event regardless of outcome removed every listener — including
    // `pointerup` — on a `pointerdown` whose `resume()` attempt did not
    // actually take, so the release that would have genuinely unlocked it
    // was never heard (#1717 cold-review round 36). Only stop once the
    // context is confirmed running.
    useEffect(() => {
        if (mode !== 'sound') return
        const events = ['pointerdown', 'pointerup', 'keyup'] as const
        const unlockOnce = () => {
            void unlockBlockedAlertAudioContext().then((unlocked) => {
                if (!unlocked) return
                events.forEach((event) => document.removeEventListener(event, unlockOnce))
            })
        }
        events.forEach((event) => document.addEventListener(event, unlockOnce))
        return () => events.forEach((event) => document.removeEventListener(event, unlockOnce))
    }, [mode])

    const key = blockedIds.join(',')
    useEffect(() => {
        if (!ready) return
        const current = new Set(blockedIds)
        const seen = seenRef.current
        seenRef.current = current

        if (seen === null) return
        const arrived = blockedIds.some(id => !seen.has(id))
        if (!arrived || mode === 'count') return

        setAlertUntil(Date.now() + BLOCKED_ALERT_PULSE_MS)
        if (mode === 'sound') playBlockedAlertSound()
    }, [key, mode, ready]) // eslint-disable-line react-hooks/exhaustive-deps

    useEffect(() => {
        if (alertUntil === 0) return
        const remaining = alertUntil - Date.now()
        if (remaining <= 0) {
            setAlertUntil(0)
            return
        }
        const timer = setTimeout(() => {
            setAlertUntil(0)
            setNow(value => value + 1)
        }, remaining)
        return () => clearTimeout(timer)
    }, [alertUntil])

    void now
    return alertUntil > 0
}

export type BlockedJumpDirection = 'none' | 'up' | 'down' | 'both'

const BLOCKED_DIRECTION_GLYPH: Record<BlockedJumpDirection, string | null> = {
    none: null,
    up: '\u2191',
    down: '\u2193',
    both: '\u2195'
}

/**
 * Search-expanded escape hatch only (#1717 / #1996). The normal toolbar's
 * blocked lens lives in the combined Sort-and-filter menu; that menu
 * unmounts along with the rest of the actions row while search is expanded,
 * so turning "Blocked only" on there and then expanding search would leave
 * no way to turn it back off. Do not resurrect this as a standalone
 * normal-toolbar control — the menu row is the only toggle outside search.
 */
function BlockedSearchLensToggle(props: {
    active: boolean
    onToggle: () => void
}) {
    const { t } = useTranslation()
    const label = t('sessions.view.blockedOnly')

    return (
        <button
            type="button"
            onClick={props.onToggle}
            data-testid="blocked-lens-toggle"
            aria-pressed={props.active}
            title={label}
            aria-label={label}
            className={cn(
                'flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]',
                props.active
                    ? 'bg-[var(--app-badge-warning-bg)] text-[var(--app-badge-warning-text)]'
                    : 'text-[var(--app-hint)] hover:bg-[var(--app-subtle-bg)]'
            )}
        >
            {props.active ? <CheckIcon className="h-4 w-4" /> : <BlockedFlagIcon className="h-4 w-4" />}
        </button>
    )
}

function BlockedFlagIcon(props: { className?: string }) {
    return (
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" className={props.className} aria-hidden="true">
            <path d="M4 21V4h13l-2 4 2 4H4" />
        </svg>
    )
}

/**
 * Always-visible blocked counter (#1717).
 *
 * This is the off-viewport answer. Edge chevrons cannot do this job: the
 * session list collapses directory groups and caps each group's preview, so a
 * blocked row is frequently not merely scrolled out of view but absent from
 * the DOM entirely — a "scroll down" hint would strand the operator on a
 * collapsed header. A header counter is always on screen, states a number, and
 * its click makes the row reachable before travelling to it.
 *
 * Deliberately a plain action button, not a toggle: the blocked-only lens is
 * its own sibling control below, so keyboard and assistive activation reach
 * both behaviours natively rather than depending on a long-press gesture.
 */
function BlockedJumpPill(props: {
    count: number
    direction: BlockedJumpDirection
    /** Briefly true after a NEW blocker arrives — see `useBlockedArrivalAlert`. */
    alerting: boolean
    /** Runs in the capture phase, so that `onJump` already belongs to the list it renders. */
    onBeforeJump: () => void
    onJump: (viaKeyboard: boolean) => void
}) {
    const { t } = useTranslation()
    const glyph = BLOCKED_DIRECTION_GLYPH[props.direction]
    const label = t('sessions.blocked.jump', { count: props.count })

    return (
        <button
            type="button"
            onClickCapture={props.onBeforeJump}
            onClick={(event) => props.onJump(event.detail === 0)}
            data-testid="blocked-jump-pill"
            title={label}
            aria-label={label}
            className={cn(
                'flex h-9 shrink-0 items-center gap-1 rounded-full border px-2.5 text-xs font-semibold tabular-nums transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]',
                'border-[var(--app-badge-warning-border)] text-[var(--app-badge-warning-text)] hover:bg-[var(--app-badge-warning-bg)]',
                // Pulse only on arrival, never continuously: a permanent pulse
                // at fleet scale is wallpaper within a day, and this needs to
                // still mean something on day 200.
                props.alerting ? 'bg-[var(--app-badge-warning-bg)] animate-blocked-alert' : ''
            )}
        >
            <BlockedFlagIcon className="h-3.5 w-3.5" />
            <span>{props.count}</span>
            {glyph ? <span aria-hidden="true">{glyph}</span> : null}
        </button>
    )
}

export type SessionTimeRange = {
    start: number | null
    end: number | null
}

export function getSessionTimeRange(start: string, end: string): SessionTimeRange | null {
    const startDate = parseLocalDate(start)
    const endDate = parseLocalDate(end)
    if (!startDate || !endDate) return null
    if (endDate) endDate.setDate(endDate.getDate() + 1)
    return { start: startDate.getTime(), end: endDate.getTime() }
}

export function sessionMatchesTimeRange(
    session: SessionSummary,
    range: SessionTimeRange | null,
    selectedSessionId?: string | null
): boolean {
    if (!range || session.id === selectedSessionId) return true
    if (range.start !== null && session.updatedAt < range.start) return false
    if (range.end !== null && session.updatedAt >= range.end) return false
    return true
}
function SessionsEmptyState(props: {
    onNewSession: () => void
    onBrowse?: () => void
}) {
    const { t } = useTranslation()
    return (
        <div className="flex flex-col items-center justify-center gap-3 px-6 py-16 text-center">
            <svg
                xmlns="http://www.w3.org/2000/svg"
                width="44"
                height="44"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
                className="text-[var(--app-hint)] opacity-60"
            >
                <rect x="3" y="4" width="18" height="16" rx="2" />
                <path d="M3 9h18" />
                <path d="M8 14h8" />
                <path d="M8 17h5" />
            </svg>
            <div className="text-base font-medium text-[var(--app-fg)]">
                {t('sessions.empty.title')}
            </div>
            <div className="max-w-sm text-sm text-[var(--app-hint)]">
                {t('sessions.empty.hint')}
            </div>
            <div className="flex items-center gap-2 mt-2">
                <button
                    type="button"
                    onClick={props.onNewSession}
                    className="px-4 py-1.5 text-sm rounded-lg bg-[var(--app-button)] text-[var(--app-button-text)] font-medium hover:opacity-90 transition-opacity"
                >
                    {t('sessions.empty.startSession')}
                </button>
                {props.onBrowse && (
                    <button
                        type="button"
                        onClick={props.onBrowse}
                        className="px-4 py-1.5 text-sm rounded-lg border border-[var(--app-border)] text-[var(--app-fg)] hover:bg-[var(--app-subtle-bg)] transition-colors"
                    >
                        {t('sessions.empty.browse')}
                    </button>
                )}
            </div>
        </div>
    )
}

type MachineGroup = {
    machineId: string | null
    label: string
    projectGroups: SessionGroup[]
    totalSessions: number
    hasActiveSession: boolean
    hasPinnedSession: boolean
    latestOrderAt: number
}

export const UNKNOWN_MACHINE_ID = '__unknown__'
export const GROUP_SESSION_PREVIEW_LIMIT = DEFAULT_SESSION_PREVIEW_LIMIT

export function getSessionDedupKey(session: SessionSummary): string | null {
    // Collapse rows by the raw native id identity the hub resolved from full
    // metadata, compared exactly as the hub compares it: by field (not the
    // display flavor), raw value, machine and runtime binding. DSH rows carry
    // no such identity: the hub merges confirmed DSH duplicates itself, and
    // the list shows both rows until it does.
    const identity = session.metadata?.nativeIdDedup
    if (!identity) return null
    // These native ids live in one machine's local store, and the hub keeps
    // sessions recorded on different machines apart: hiding one behind the
    // other would make an imported session look deleted.
    if (isMachineScopedNativeIdField(identity.field) && identity.machineId === null) return null
    // Serialized as a tuple: machine and native ids may contain any delimiter.
    return JSON.stringify([identity.field, identity.machineId, identity.value, identity.bindingId])
}

export function deduplicateSessionsByAgentId(sessions: SessionSummary[], selectedSessionId?: string | null): SessionSummary[] {
    const byAgentId = new Map<string, SessionSummary[]>()
    const result: SessionSummary[] = []

    for (const session of sessions) {
        const dedupKey = getSessionDedupKey(session)
        if (!dedupKey) {
            result.push(session)
            continue
        }
        const group = byAgentId.get(dedupKey)
        if (group) {
            group.push(session)
        } else {
            byAgentId.set(dedupKey, [session])
        }
    }

    for (const group of byAgentId.values()) {
        group.sort((a, b) => {
            // Active session always wins — it's the live connection
            if (a.active !== b.active) return a.active ? -1 : 1
            // Among inactive duplicates, keep the selected one visible
            if (a.id === selectedSessionId) return -1
            if (b.id === selectedSessionId) return 1
            // Preserve an explicit pin when otherwise choosing by recency
            if (Boolean(a.globalPinned) !== Boolean(b.globalPinned)) return a.globalPinned ? -1 : 1
            if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1
            return b.updatedAt - a.updatedAt
        })
        // A preferred inactive row the sidebar would hide as an empty stub must
        // not hide a visible member of its group: the hub keeps both rows, and
        // the list would otherwise show neither.
        const winner = group.find(session => shouldShowSessionInSidebar(session, selectedSessionId)) ?? group[0]!
        result.push(winner)
        // The hub skips merge when two rows stay active, so no live member may
        // disappear behind its group's preferred row. Keep job-bearing losers
        // too: their outliving meter must remain reachable.
        for (const duplicate of group) {
            if (duplicate === winner) continue
            if (duplicate.active || hasRunningAttachedJob(duplicate)) {
                result.push(duplicate)
            }
        }
    }

    return result
}

export function isSidebarEmptySessionStub(session: SessionSummary): boolean {
    if (session.active || session.hasConversationContent) return false
    const meta = session.metadata
    if (!meta) return true
    if (meta.agentSessionId?.trim()) return false
    if (hasSessionTitleSignal(session)) return false
    return true
}

export function shouldShowSessionInSidebar(session: SessionSummary, selectedSessionId?: string | null): boolean {
    if (session.id === selectedSessionId) return true
    // Running attached jobs must survive before the empty-stub filter — a job can
    // register before agentSessionId/name/summary land, and idle agents still
    // need the outliving meter visible in the list.
    if (
        session.active
        || session.pinned
        || session.globalPinned
        || hasRunningAttachedJob(session)
    ) {
        return true
    }
    return !isSidebarEmptySessionStub(session)
}

export function prepareSidebarSessions(sessions: SessionSummary[], selectedSessionId?: string | null): SessionSummary[] {
    return deduplicateSessionsByAgentId(sessions, selectedSessionId)
        .filter(session => shouldShowSessionInSidebar(session, selectedSessionId))
}

// "Active sessions only" view: hide inactive sessions, but never hide the one the
// operator currently has open — otherwise toggling the filter would yank the
// selected session out from under them. Idle sessions with a running attached
// job stay visible too — that is the headline use case for session jobs.
export function filterActiveSessionsOnly(sessions: SessionSummary[], selectedSessionId?: string | null): SessionSummary[] {
    return sessions.filter(session =>
        session.active
        || session.id === selectedSessionId
        || hasUnarchivedJob(session)
    )
}

/**
 * Re-add the selected session to a filtered list if the pipeline above
 * dropped it (#1717).
 *
 * The jump-reveal exemption and the selected session's own exemption are
 * not interchangeable: every lens filter above takes ONE exempt id
 * (`revealBlockedSessionId ?? selectedSessionId`), so revealing a
 * DIFFERENT stopped blocker replaces the selected session's exemption
 * rather than adding to it, and the operator's already-open chat row
 * disappears while the jump target is shown. `unfiltered` is searched
 * (not `filtered`) because the session being restored is, by definition,
 * the one a filter above already removed — it MUST be a base no
 * `filterExemptId`-dependent filter has touched (e.g. `sidebarSessions`,
 * not `visibleSessions`), or the saved "Active sessions only" status
 * filter upstream (`listView.status`, applied against the CURRENT
 * `filterExemptId` before this function ever runs) can have already
 * dropped the selected session from `unfiltered` itself, leaving nothing
 * to restore from (#1717 cold-review round 29).
 */
export function restoreSelectedSessionExemption<T extends SessionSummary>(
    filtered: T[],
    unfiltered: T[],
    selectedSessionId: string | null | undefined,
    filterExemptId: string | null | undefined
): T[] {
    if (selectedSessionId == null || selectedSessionId === filterExemptId) {
        return filtered
    }
    if (filtered.some(session => session.id === selectedSessionId)) {
        return filtered
    }
    const selectedSession = unfiltered.find(session => session.id === selectedSessionId)
    return selectedSession ? [...filtered, selectedSession] : filtered
}

/**
 * List-view status filter with the #1404 jobs exception on "active": idle rows
 * that still have a running attachedJob stay visible (and stay out of archived).
 */
/**
 * Owns the dismissal dialog and its mutation for as long as one is open.
 *
 * Deliberately a separate component rather than a hook on `SessionList`: the
 * row-render-isolation guard watches `useSessionActions` as its proxy for "no
 * row re-rendered", and calling it on every `SessionList` render would both
 * trip that guard and run a mutation hook for a null session continuously.
 * Mounted while a target exists and unmounted when it clears, so the draft
 * inside the dialog survives the row moving between sections — which is the
 * whole point — without the row owning it.
 */
function UnblockDialogHost(props: {
    target: UnblockDialogTarget
    api: ApiClient | null
    scrollContainer: React.RefObject<HTMLDivElement | null>
    onClose: (token: UnblockDialogTarget) => void
}) {
    const { target } = props
    const { acknowledgeBlocked, isPending } = useSessionActions(props.api, target.sessionId)
    return (
        <UnblockReasonDialog
            isOpen
            sessionTitle={target.title}
            blockedLabel={target.label}
            blockedNote={target.note}
            isPending={isPending}
            // Resolved at restore time rather than captured: the row this was
            // opened from may have moved, or be gone from the DOM entirely.
            // The jump pill is the stable fallback, so focus never lands on
            // the document body.
            // The element carrying `data-session-id` IS the row button, so a
            // descendant selector found nothing. And the jump pill is not a
            // safe fallback: dismissing the LAST blocker unmounts it, which
            // left focus on the document body. The header row is always
            // mounted and carries `tabIndex={-1}` for exactly this.
            returnFocusTo={() => props.scrollContainer.current
                ?.querySelector<HTMLElement>(
                    `[data-session-id="${CSS.escape(target.sessionId)}"]`
                )
                ?? document.querySelector<HTMLElement>('[data-testid="blocked-jump-pill"]')
                ?? document.querySelector<HTMLElement>('[data-testid="session-list-header-row"]')}
            onClose={() => props.onClose(props.target)}
            onConfirm={async (reason) => {
                await acknowledgeBlocked({
                    reason,
                    observed: { at: target.at, key: target.key }
                })
            }}
        />
    )
}

function blockedJumpDirection(above: number, below: number): BlockedJumpDirection {
    if (above > 0 && below > 0) return 'both'
    if (above > 0) return 'up'
    return below > 0 ? 'down' : 'none'
}

/**
 * Which blocked row the jump pill should travel to (#1717).
 *
 * The pill draws an arrow from measured off-screen counts, but the target was
 * chosen by a cursor cycling through every blocker in update order — so with a
 * newer blocker already visible and an older one below the fold, the arrow
 * pointed down and the first click selected the row already on screen. The
 * operator had to click twice to go where the arrow said.
 *
 * A single direction is honoured by travelling to the nearest off-screen row
 * that way. With blockers both above and below, the arrow is not promising one
 * direction, so the fallback order keeps cycling and repeated clicks still
 * reach everything.
 *
 * `visited` breaks a second failure (cold-review round 21): a one-way arrow
 * always re-selects the nearest off-screen row in that direction, so with a
 * blocker pinned on screen, a second below the fold, and a third hidden by a
 * machine filter (never present in `above`/`below` at all), a down arrow
 * alternates between the first two forever and the third — which the pill's
 * own count promises exists — is never reached. Skipping an already-visited
 * directional candidate drops through to `fallbackOrder`, which the caller
 * builds from every counted blocker, filtered ones included.
 */
export function chooseBlockedJumpTarget(options: {
    direction: BlockedJumpDirection
    above: string[]
    below: string[]
    visited: ReadonlySet<string>
    fallbackOrder: string[]
}): string {
    const { direction, above, below, visited, fallbackOrder } = options
    // `above` is in document order, so the LAST entry is nearest the viewport.
    // `both` tries the SAME measured, guaranteed-off-screen candidates as
    // the single-direction cases — nearest `above` first, then `below` —
    // before ever reaching `fallbackOrder` below. Skipping straight to
    // `fallbackOrder` for `both` used to let an already-ON-SCREEN row
    // (not scoped to off-screen at all) win over a genuinely off-screen
    // blocker the arrow was already promising existed (#1717 cold-review
    // round 36).
    if (direction === 'up' || direction === 'both') {
        for (let i = above.length - 1; i >= 0; i -= 1) {
            if (!visited.has(above[i]!)) return above[i]!
        }
    }
    if (direction === 'down' || direction === 'both') {
        for (const id of below) {
            if (!visited.has(id)) return id
        }
    }
    for (const id of fallbackOrder) {
        if (!visited.has(id)) return id
    }
    // Every counted blocker was visited this cycle. The caller clears
    // `visited` before the lap that would hit this, so it is only reachable
    // from a stale snapshot mid-render — keep moving rather than return
    // nothing.
    return fallbackOrder[0] ?? above[above.length - 1] ?? below[0] ?? ''
}

/**
 * Off-screen blocked rows, above and below, as IDENTITIES (#1717).
 *
 * One list feeding both the arrow and the jump target, because two
 * computations of "which blockers are off-screen" drifted apart twice: the
 * arrow counted collapsed rows via their section header while the click could
 * only see mounted rows, so an up arrow from a collapsed section was answered
 * by a click that landed on a visible row below it.
 *
 * A collapsed section's rows leave the DOM once its transition settles, so
 * they are taken from state and positioned at the section header — which is
 * both where the arrow was computed from and where activating the pill lands.
 */
export function collectOffscreenBlockers(options: {
    bounds: { top: number; bottom: number }
    mounted: Array<{ id: string; top: number; bottom: number; height: number; collapsed: boolean }>
    collapsedSections: Array<{ ids: string[]; headerRect: { top: number; bottom: number } | null }>
}): { above: string[]; below: string[] } {
    // Collected into ONE position-ordered list before splitting into
    // above/below (#1717 cold-review round 30) — appending every collapsed
    // section's ids after all mounted ones (the previous two-pass shape)
    // put them last in `above` regardless of where their header actually
    // sits. A collapsed Pinned section above an expanded Blocked section
    // (both off-screen) made `chooseBlockedJumpTarget`'s "up" branch —
    // `above[above.length - 1]`, nearest the viewport — pick Pinned's id
    // over Blocked's, even though Blocked's mounted rows sit CLOSER to the
    // viewport than Pinned's collapsed header.
    const seen = new Set<string>()
    const positioned: Array<{ id: string; top: number; bottom: number }> = []
    for (const row of options.mounted) {
        if (row.collapsed) continue
        if (row.height <= 0) continue
        seen.add(row.id)
        positioned.push({ id: row.id, top: row.top, bottom: row.bottom })
    }
    for (const section of options.collapsedSections) {
        const rect = section.headerRect
        if (!rect) continue
        for (const id of section.ids) {
            if (seen.has(id)) continue
            seen.add(id)
            positioned.push({ id, top: rect.top, bottom: rect.bottom })
        }
    }
    positioned.sort((a, b) => a.top - b.top)
    const above: string[] = []
    const below: string[] = []
    for (const item of positioned) {
        if (item.bottom <= options.bounds.top) above.push(item.id)
        else if (item.top >= options.bounds.bottom) below.push(item.id)
    }
    return { above, below }
}

export function filterSessionsForListStatus(
    sessions: SessionSummary[],
    status: SessionListView['status'],
    selectedSessionId?: string | null
): SessionSummary[] {
    if (status === 'all') return sessions
    if (status === 'active') return filterActiveSessionsOnly(sessions, selectedSessionId)
    return sessions.filter(session =>
        session.id === selectedSessionId
        || (!session.active && !hasUnarchivedJob(session))
    )
}

// "Unread only" view: same rule as above, the open session always stays visible.
export function filterUnreadSessionsOnly<T extends Pick<SessionSummary, 'id'>>(
    sessions: T[],
    isUnread: (session: T) => boolean,
    selectedSessionId?: string | null
): T[] {
    return sessions.filter(session => session.id === selectedSessionId || isUnread(session))
}

// "Working only" view (#2002): same predicate as the running-sessions
// "working" bucket — mid-turn or driving a background task, not merely
// connected. The selected session stays visible, same rule as the other
// ephemeral lenses.
export function filterWorkingSessionsOnly(
    sessions: SessionSummary[],
    selectedSessionId?: string | null
): SessionSummary[] {
    return sessions.filter(session =>
        session.id === selectedSessionId
        || hasAgentForegroundWork(session)
    )
}

// Keep the open session visible while filtering so changing the lens never
// removes the conversation currently shown in the main pane.
export function filterScratchlistSessionsOnly(
    sessions: SessionSummary[],
    selectedSessionId: string | null | undefined,
    scratchlistSessionIds: ReadonlySet<string>
): SessionSummary[] {
    return sessions.filter(session =>
        session.id === selectedSessionId
        || scratchlistSessionIds.has(session.id)
    )
}

// Paginated session previews move one batch at a time in either direction.
// Counts always stay within the configured preview floor and the group total.
export function getNextSessionVisibleCount(current: number, step: number, total: number): number {
    return Math.min(current + Math.max(1, step), total)
}

export function getPreviousSessionVisibleCount(current: number, step: number): number {
    const normalizedStep = Math.max(1, step)
    return Math.max(normalizedStep, current - normalizedStep)
}

// Without a view this is the long-standing order: by the user's last message,
// so agent output and liveness never reorder the list.
const LEGACY_LIST_ORDER: Pick<SessionListView, 'sort' | 'activeFirst'> = { sort: 'last-message', activeFirst: false }

export function groupSessionsByDirectory(
    sessions: SessionSummary[],
    order: Pick<SessionListView, 'sort' | 'activeFirst'> = LEGACY_LIST_ORDER
): SessionGroup[] {
    const compare = createSessionComparator(order)
    const groups = new Map<string, { directory: string; machineId: string | null; sessions: SessionSummary[] }>()

    sessions.forEach(session => {
        const path = getSessionProjectPath(session.metadata) ?? 'Other'
        const machineId = session.metadata?.machineId ?? null
        const key = `${machineId ?? UNKNOWN_MACHINE_ID}::${path}`
        if (!groups.has(key)) {
            groups.set(key, {
                directory: path,
                machineId,
                sessions: []
            })
        }
        groups.get(key)!.sessions.push(session)
    })

    return Array.from(groups.entries())
        .map(([key, group]) => {
            const sortedSessions = [...group.sessions].sort((a, b) => {
                if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1
                return compare(a, b)
            })
            const latestOrderAt = group.sessions.reduce(
                (max, s) => Math.max(max, getSessionSortKey(s, order.sort)),
                -Infinity
            )
            const hasActiveSession = group.sessions.some(s => s.active)
            const hasPinnedSession = group.sessions.some(s => s.pinned)
            const displayName = getSessionProjectLabel(group.directory)

            return {
                key,
                directory: group.directory,
                displayName,
                machineId: group.machineId,
                sessions: sortedSessions,
                latestOrderAt,
                hasActiveSession,
                hasPinnedSession
            }
        })
        .sort((a, b) => {
            if (a.hasPinnedSession !== b.hasPinnedSession) {
                return a.hasPinnedSession ? -1 : 1
            }
            if (order.activeFirst && a.hasActiveSession !== b.hasActiveSession) {
                return a.hasActiveSession ? -1 : 1
            }
            return compareDescWithKeyTiebreak(
                { key: a.key, order: a.latestOrderAt },
                { key: b.key, order: b.latestOrderAt }
            )
        })
}


function readClosedProjects(storageKey: string | null): Set<string> {
    if (!storageKey) return new Set()
    try {
        const stored: unknown = JSON.parse(localStorage.getItem(storageKey) ?? '[]')
        return new Set(Array.isArray(stored) ? stored.filter((key): key is string => typeof key === 'string') : [])
    } catch { return new Set() }
}

export function expandSelectedSessionCollapseOverrides(
    overrides: Map<string, boolean>,
    group: { key: string }
): Map<string, boolean> {
    // Keep auto-expanded paths open after selection moves so content above the
    // clicked row does not collapse and displace the sidebar viewport.
    if (overrides.get(group.key) === false) {
        return overrides
    }

    const next = new Map(overrides)
    next.set(group.key, false)
    return next
}

function groupByMachine(
    groups: SessionGroup[],
    resolveMachineLabel: (id: string | null) => string
): MachineGroup[] {
    const map = new Map<string, MachineGroup>()
    for (const g of groups) {
        const key = g.machineId ?? UNKNOWN_MACHINE_ID
        let mg = map.get(key)
        if (!mg) {
            mg = {
                machineId: g.machineId,
                label: resolveMachineLabel(g.machineId),
                projectGroups: [],
                totalSessions: 0,
                hasActiveSession: false,
                hasPinnedSession: false,
                latestOrderAt: -Infinity,
            }
            map.set(key, mg)
        }
        mg.projectGroups.push(g)
        mg.totalSessions += g.sessions.length
        if (g.hasActiveSession) mg.hasActiveSession = true
        if (g.hasPinnedSession) mg.hasPinnedSession = true
        if (g.latestOrderAt > mg.latestOrderAt) mg.latestOrderAt = g.latestOrderAt
    }
    return [...map.values()].sort((a, b) => {
        if (a.hasPinnedSession !== b.hasPinnedSession) return a.hasPinnedSession ? -1 : 1
        return compareDescWithKeyTiebreak(
            { key: a.machineId ?? UNKNOWN_MACHINE_ID, order: a.latestOrderAt },
            { key: b.machineId ?? UNKNOWN_MACHINE_ID, order: b.latestOrderAt }
        )
    })
}

function CopyPathButton({ path, className }: { path: string; className?: string }) {
    const [copied, setCopied] = useState(false)
    const timerRef = useRef<ReturnType<typeof setTimeout>>(undefined)

    const handleClick = (e: React.MouseEvent) => {
        e.stopPropagation()
        void safeCopyToClipboard(path).then(
            () => {
                setCopied(true)
                clearTimeout(timerRef.current)
                timerRef.current = setTimeout(() => setCopied(false), 1500)
            },
            () => {
                // Copy is a convenience action; stay quiet when the browser blocks it.
            }
        )
    }

    useEffect(() => () => clearTimeout(timerRef.current), [])

    return (
        <button
            type="button"
            className={`shrink-0 p-0.5 rounded transition-colors ${copied ? 'text-[var(--app-badge-success-text)]' : 'text-[var(--app-hint)] hover:text-[var(--app-fg)]'} ${className ?? ''}`}
            title={copied ? 'Copied!' : `Copy: ${path}`}
            onClick={handleClick}
        >
            {copied
                ? <CheckIcon className="h-3.5 w-3.5" />
                : <CopyIcon className="h-3.5 w-3.5" />
            }
        </button>
    )
}


function SearchIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <circle cx="11" cy="11" r="8" />
            <path d="m21 21-4.35-4.35" />
        </svg>
    )
}

function ChevronDownIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
            aria-hidden="true"
        >
            <path d="m6 9 6 6 6-6" />
        </svg>
    )
}

function XIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <path d="M18 6 6 18" />
            <path d="m6 6 12 12" />
        </svg>
    )
}

/** Metadata scope: an ID card, for title/summary/path/Agent/machine/ID. */
function ScopeMetadataIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
            aria-hidden="true"
        >
            <rect x="3" y="4" width="18" height="16" rx="2" />
            <circle cx="8.5" cy="10" r="1.8" />
            <path d="M5.5 16.6c.5-1.3 1.6-2 3-2s2.5.7 3 2" />
            <path d="M14.5 9.5h4M14.5 13.5h4" />
        </svg>
    )
}

/** Content scope: a speech bubble with text, for the message full-text index. */
function ScopeContentIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
            aria-hidden="true"
        >
            <path d="M21 15a2 2 0 0 1-2 2H8l-4 4V5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2Z" />
            <path d="M8 8.5h9M8 12.5h6" />
        </svg>
    )
}

function PlusIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="24"
            height="24"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
        >
            <line x1="12" y1="5" x2="12" y2="19" />
            <line x1="5" y1="12" x2="19" y2="12" />
        </svg>
    )
}

function ChevronIcon(props: { className?: string; collapsed?: boolean }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={`${props.className ?? ''} transition-transform duration-200 ${props.collapsed ? '' : 'rotate-90'}`}
            aria-hidden="true"
        >
            <polyline points="9 18 15 12 9 6" />
        </svg>
    )
}

function FolderIcon(props: { className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.75"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
            aria-hidden="true"
        >
            <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
        </svg>
    )
}

function SessionPreviewArrowIcon(props: { direction: 'up' | 'down'; className?: string }) {
    return (
        <svg
            xmlns="http://www.w3.org/2000/svg"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2"
            strokeLinecap="round"
            strokeLinejoin="round"
            className={props.className}
            aria-hidden="true"
        >
            {props.direction === 'up' ? (
                <path d="M12 19V5m-6 6 6-6 6 6" />
            ) : (
                <path d="M12 5v14m6-6-6 6-6-6" />
            )}
        </svg>
    )
}

export { getSessionTitle } from '@/lib/sessionTitle'
export { sessionMatchesQuery } from '@/lib/sessionListSearch'

export function normalizeSearch(value: string | null | undefined): string {
    return (value ?? '').trim().toLowerCase()
}

export function sessionMatchesSearchMode(
    session: SessionSummary,
    query: string,
    machineLabel: string,
    mode: SessionSearchMode = 'default'
): boolean {
    if (!query) return true
    const matches = sessionMatchesQuery(session, query, machineLabel)
    return mode === 'exclude' ? !matches : matches
}

export function getVisibleSessionPreview(
    sessions: SessionSummary[],
    options: {
        expanded?: boolean
        selectedSessionId?: string | null
        limit?: number
        isUnread?: (session: SessionSummary) => boolean
        /** Rows that stay visible past the limit for a reason of their own. */
        isRequired?: (session: SessionSummary) => boolean
    } = {}
): SessionSummary[] {
    const limit = options.limit ?? GROUP_SESSION_PREVIEW_LIMIT
    if (options.expanded || sessions.length <= limit) return sessions

    const requiredIds = new Set<string>()
    for (const session of sessions) {
        if (session.active && session.pendingRequestsCount > 0) requiredIds.add(session.id)
        else if (options.isRequired?.(session)) requiredIds.add(session.id)
        else if (options.isUnread?.(session)) requiredIds.add(session.id)
    }
    if (options.selectedSessionId && sessions.some(session => session.id === options.selectedSessionId)) {
        requiredIds.add(options.selectedSessionId)
    }

    return sessions.filter((session, index) => {
        return index < limit || requiredIds.has(session.id)
    })
}

export function getExpandedSessionPreviewLimit(
    sessions: SessionSummary[],
    visibleSessions: SessionSummary[],
    currentLimit: number,
    step: number
): number {
    if (visibleSessions.length === sessions.length) return currentLimit
    const visibleIds = new Set(visibleSessions.map(session => session.id))
    let nextLimit = currentLimit
    let revealedCount = 0
    while (nextLimit < sessions.length && revealedCount < step) {
        if (!visibleIds.has(sessions[nextLimit]!.id)) revealedCount += 1
        nextLimit += 1
    }
    return nextLimit
}

export function getCollapsedSessionPreviewLimit(
    sessions: SessionSummary[],
    requiredSessions: SessionSummary[],
    currentLimit: number,
    step: number
): number {
    const floor = Math.max(1, step)
    const requiredIds = new Set(requiredSessions.map(session => session.id))
    let previousLimit = Math.min(currentLimit, sessions.length)
    let hiddenCount = 0
    while (previousLimit > floor && hiddenCount < floor) {
        previousLimit -= 1
        if (!requiredIds.has(sessions[previousLimit]!.id)) hiddenCount += 1
    }
    return previousLimit
}

export function shouldShowPinnedDivider(sessions: SessionSummary[], index: number): boolean {
    if (index <= 0 || index >= sessions.length) return false
    return Boolean(sessions[index - 1]?.pinned) && !sessions[index]?.pinned
}

/** Upper bound on how often the open-session tick re-measures during list churn. */
const TICK_RECOMPUTE_THROTTLE_MS = 100

/**
 * Browsers clamp how small a scrollbar thumb can shrink to (commonly ~20px)
 * so it stays grabbable on very long lists. We can't read the real native
 * value from JS, so this is an approximation of that floor, used only to
 * project the mark onto a plausible thumb geometry — not a claim that it
 * matches any particular browser's thumb exactly.
 */
const ASSUMED_MIN_THUMB_PX = 20

/**
 * Map the open session row's centered scroll position onto a 0..1 position on
 * the session-list scrollbar rail, projected through an assumed thumb size so
 * the mark lines up with where a thumb's CENTER would sit, not the full rail.
 *
 * `scrollRatio` is where the row's centered scroll offset falls across the
 * thumb's travel range (`scrollTop = 0` to `scrollTop = scrollHeight -
 * clientHeight`) — not the full `scrollHeight`, which conflates "where the
 * row sits in the document" with "where the thumb sits on the rail".
 *
 * That ratio alone still isn't a rail position: a thumb has height, so its
 * center only travels `clientHeight - thumbHeight`, inset by `thumbHeight / 2`
 * from each end. Skipping that inset places the mark where a thumb with zero
 * height would center — off from the real thumb by up to half its height.
 *
 * Returns null when a mark would lie: nothing overflows (no scrollbar), or
 * the row has no laid-out height yet.
 */
export function computeOpenSessionTickRatio(input: {
    scrollHeight: number
    clientHeight: number
    contentOffsetTop: number
    targetHeight: number
}): number | null {
    const { scrollHeight, clientHeight, contentOffsetTop, targetHeight } = input
    if (!(scrollHeight > 0) || !(clientHeight > 0)) return null
    const scrollRange = scrollHeight - clientHeight
    if (scrollRange <= 0) return null
    if (!(targetHeight > 0)) return null
    const centeredScrollTop = contentOffsetTop + targetHeight / 2 - clientHeight / 2
    const scrollRatio = Math.min(1, Math.max(0, centeredScrollTop / scrollRange))
    if (!Number.isFinite(scrollRatio)) return null

    const proportionalThumbHeight = (clientHeight * clientHeight) / scrollHeight
    const thumbHeight = Math.min(clientHeight, Math.max(ASSUMED_MIN_THUMB_PX, proportionalThumbHeight))
    const thumbTravel = clientHeight - thumbHeight
    if (thumbTravel <= 0) return 0.5
    const thumbCenterPx = thumbHeight / 2 + scrollRatio * thumbTravel
    const railRatio = thumbCenterPx / clientHeight
    if (!Number.isFinite(railRatio)) return null
    return Math.min(1, Math.max(0, railRatio))
}

export function shouldShowOpenSessionTick(input: {
    selectedSessionId: string | null | undefined
    rowFound: boolean
    insideCollapsedPanel: boolean
    rowFullyVisible: boolean
    tickRatio: number | null
}): boolean {
    if (!input.selectedSessionId) return false
    if (!input.rowFound) return false
    if (input.insideCollapsedPanel) return false
    // The row's own highlight already marks it as current while it's on
    // screen; the mark exists for the case the highlight can't cover, which
    // is the row being OFF screen. Showing both risks the exact ambiguity
    // #2639 reported (the mark can sit a few rows off from an already-visible
    // selection) for no benefit, since the highlight is already unambiguous.
    if (input.rowFullyVisible) return false
    return input.tickRatio != null
}

/** True when the row's full height sits within the scroll container's visible viewport. */
export function isSessionRowFullyVisible(
    containerRect: { top: number; bottom: number },
    rowRect: { top: number; bottom: number }
): boolean {
    return rowRect.top >= containerRect.top && rowRect.bottom <= containerRect.bottom
}

/**
 * Project group headers are `sticky top-0`: once scrolled to, they pin at the
 * container's own top edge and visually cover whatever scrolls underneath,
 * even though that content's `getBoundingClientRect()` still reports it as
 * sitting inside the container's geometric bounds. A header only occludes
 * while it is actually pinned there (`rect.top <= containerTop`) — one still
 * in normal flow further down the list doesn't count. Returns the lowest
 * point still covered, so the effective visible area starts below it.
 */
export function computeEffectiveViewportTop(
    containerTop: number,
    stickyHeaderRects: Array<{ top: number; bottom: number }>
): number {
    let effectiveTop = containerTop
    for (const rect of stickyHeaderRects) {
        if (rect.top <= containerTop && rect.bottom > effectiveTop) {
            effectiveTop = rect.bottom
        }
    }
    return effectiveTop
}

/** True when the row sits inside any closed `.collapsible-panel` ancestor (group collapsed). */
export function isSessionRowInsideCollapsedPanel(row: Element): boolean {
    return row.closest('.collapsible-panel:not([data-open])') != null
}

export function measureOpenSessionTickContentOffset(
    container: HTMLElement,
    row: HTMLElement
): { contentOffsetTop: number; targetHeight: number } {
    const containerRect = container.getBoundingClientRect()
    const rowRect = row.getBoundingClientRect()
    return {
        contentOffsetTop: rowRect.top - containerRect.top + container.scrollTop,
        targetHeight: rowRect.height,
    }
}

export function SessionListSearch(props: {
    searchRef?: (node: HTMLDivElement | null) => void
    value: string
    onChange: (value: string) => void
    customStart?: string
    customEnd?: string
    sessionActivityDates?: ReadonlySet<string>
    onDateRangeChange?: (start: string, end: string) => void
    expanded: boolean
    onExpandedChange: (expanded: boolean) => void
    keepExpandedOnBlur?: boolean
    onSearchKeyDown?: (event: KeyboardEvent<HTMLInputElement>) => void
    onSearchKeyUp?: (event: KeyboardEvent<HTMLInputElement>) => void
    showDateFilter?: boolean
    hideScopeTip?: boolean
    searchMode?: 'metadata' | 'content'
    onSearchModeChange?: (mode: 'metadata' | 'content') => void
    searchMatchMode?: SessionSearchMode
    onSearchMatchModeChange?: (mode: SessionSearchMode) => void
    /** Minimum width of icon + clear. Query text may shrink; these may not. */
    chromeMinPx?: number
    /**
     * Caps the collapsed query group so machine menu + More stay in the row.
     * The 9rem chip is a ceiling, not a reservation (#2040).
     */
    maxWidthPx?: number
}) {
    const { t } = useTranslation()

    const [searchMatchModeOpen, setSearchMatchModeOpen] = useState(false)

    const inputRef = useRef<HTMLInputElement>(null)
    const collapsedButtonRef = useRef<HTMLButtonElement>(null)
    const scopeButtonRef = useRef<HTMLButtonElement>(null)
    const scopeFue = useFue('session-list-search-scope')

    const [datePickerOpen, setDatePickerOpen] = useState(false)
    const dateButtonRef = useRef<HTMLButtonElement>(null)
    const hasDateFilter = props.customStart !== undefined
        && props.customEnd !== undefined
        && props.sessionActivityDates !== undefined
        && props.onDateRangeChange !== undefined
    const hasDateRange = hasDateFilter && Boolean(props.customStart && props.customEnd)
    const showDateFilter = props.showDateFilter !== false && hasDateFilter

    useEffect(() => {
        if (props.expanded) {
            inputRef.current?.focus()
        } else {
            setDatePickerOpen(false)
            setSearchMatchModeOpen(false)
        }
    }, [props.expanded])

    const returnDateFocus = () => {
        if (props.expanded) {
            inputRef.current?.focus()
            return
        }
        dateButtonRef.current?.focus()
    }

    const renderDateButton = (variant: 'standalone' | 'embedded') => (
        <div className={cn('shrink-0', variant === 'embedded' && 'flex items-stretch')}>
            <button
                ref={dateButtonRef}
                type="button"
                data-testid={variant === 'embedded'
                    ? 'session-list-search-date-embedded'
                    : 'session-list-search-date-standalone'}
                data-toolbar-chrome=""
                onClick={() => setDatePickerOpen(open => !open)}
                className={cn(
                    'relative flex shrink-0 items-center justify-center transition-colors',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] focus-visible:ring-inset',
                    variant === 'standalone'
                        ? cn(
                            'min-h-[48px] min-w-[48px] rounded-full p-2',
                            'hover:bg-[var(--app-subtle-bg)]',
                            hasDateRange ? 'text-[var(--app-link)]' : 'text-[var(--app-hint)] hover:text-[var(--app-fg)]'
                        )
                        : cn(
                            'session-list-search-date-embedded min-h-[48px] min-w-[48px] border-l border-[var(--app-border)]',
                            'hover:bg-[var(--app-subtle-bg)]',
                            hasDateRange ? 'text-[var(--app-link)]' : 'text-[var(--app-hint)] hover:text-[var(--app-fg)]'
                        )
                )}
                title={hasDateRange
                    ? props.customStart + ' - ' + props.customEnd
                    : t('sessions.timeFilter.label')}
                aria-label={hasDateRange
                    ? t('sessions.timeFilter.label') + ': ' + props.customStart + ' - ' + props.customEnd
                    : t('sessions.timeFilter.label')}
                aria-expanded={datePickerOpen}
            >
                <CalendarIcon className="h-5 w-5 shrink-0" />
                {hasDateRange ? (
                    <span
                        className={cn(
                            'absolute h-1.5 w-1.5 rounded-full bg-[var(--app-link)]',
                            variant === 'standalone' ? 'right-1 top-1' : 'right-1.5 top-1.5'
                        )}
                        aria-hidden="true"
                    />
                ) : null}
            </button>
        </div>
    )

    const datePicker = datePickerOpen ? (
        <>
            <button
                type="button"
                aria-label={t('sessions.timeFilter.close')}
                className="fixed inset-0 z-20 cursor-default"
                onClick={() => {
                    setDatePickerOpen(false)
                    returnDateFocus()
                }}
            />
            <SessionDateRangePicker
                start={props.customStart!}
                end={props.customEnd!}
                sessionActivityDates={props.sessionActivityDates!}
                onChange={props.onDateRangeChange!}
                onClear={() => {
                    props.onDateRangeChange!('', '')
                    returnDateFocus()
                }}
                onClose={() => {
                    setDatePickerOpen(false)
                    returnDateFocus()
                }}
                align={props.expanded ? 'right' : 'left'}
            />
        </>
    ) : null

    const searchMode = props.searchMode ?? 'metadata'
    const searchMatchMode = props.searchMatchMode ?? 'default'
    const canSearchContent = Boolean(props.onSearchModeChange)
    const canChangeSearchMatchMode = Boolean(props.onSearchMatchModeChange)
    const searchLabel = searchMode === 'content'
        ? t('sessions.search.content.placeholder')
        : t('sessions.search.open')

    // Metadata/content scope is a two-state toggle; include/exclude is an
    // orthogonal metadata-search control and is hidden while searching content.
    const otherSearchMode = searchMode === 'content' ? 'metadata' : 'content'
    const scopeHint = t('sessions.search.scope.' + searchMode + '.description')
        + '. '
        + t('sessions.search.scope.switch', {
            scope: t('sessions.search.scope.' + otherSearchMode + '.name'),
        })
    const ScopeIcon = searchMode === 'content' ? ScopeContentIcon : ScopeMetadataIcon

    const renderSearchScope = () => canSearchContent ? (
        <>
            <button
                ref={scopeButtonRef}
                type="button"
                data-testid="session-list-search-scope"
                data-search-scope={searchMode}
                onClick={() => {
                    if (!props.hideScopeTip) scopeFue.engage()
                    props.onSearchModeChange?.(otherSearchMode)
                }}
                // Hit target matches the clear endcap so the scope is as tappable
                // as the action beside it (tiann/hapi#2081).
                className={cn(
                    'session-list-search-scope relative flex min-h-[48px] min-w-[48px] shrink-0 items-center justify-center',
                    'border-r border-[var(--app-border)] transition-colors',
                    'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] focus-visible:ring-inset',
                    searchMode === 'content'
                        ? 'bg-[var(--app-subtle-bg)] text-[var(--app-link)] hover:bg-[var(--app-secondary-bg)]'
                        : 'text-[var(--app-hint)] hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]'
                )}
                title={scopeHint}
                aria-label={scopeHint}
            >
                <ScopeIcon className="h-5 w-5 shrink-0" />
                {!props.hideScopeTip && scopeFue.status !== 'acknowledged' ? (
                    <FueDot
                        pulsing={scopeFue.status === 'unseen'}
                        ariaLabel={t('fue.newFeatureDot')}
                    />
                ) : null}
            </button>
            {!props.hideScopeTip && scopeFue.status === 'engaging' ? (
                <FueCallout
                    title={t('sessions.search.scope.fueTitle')}
                    body={t('sessions.search.scope.fueBody')}
                    onDismiss={scopeFue.dismiss}
                    dismissLabel={t('fue.gotIt')}
                    closeAriaLabel={t('fue.closeAriaLabel')}
                    anchorRef={scopeButtonRef}
                />
            ) : null}
        </>
    ) : null

    // Exclude mode is used in a tiny fraction of searches (tiann/hapi#3008),
    // so the control carries no label — and no row width — until it's
    // actually doing something non-default.
    const isSearchMatchModeActive = searchMatchMode !== 'default'

    const renderSearchMatchMode = () => canChangeSearchMatchMode && searchMode === 'metadata' ? (
        <div className="relative shrink-0">
            <button
                type="button"
                data-testid="session-list-search-match-mode"
                aria-label={t('sessions.search.scope.toggle')}
                aria-expanded={searchMatchModeOpen}
                title={isSearchMatchModeActive ? t(`sessions.search.scope.${searchMatchMode}`) : t('sessions.search.scope.toggle')}
                onClick={() => setSearchMatchModeOpen(open => !open)}
                className={cn(
                    'flex h-full items-center gap-0.5 border-r border-[var(--app-border)] text-xs leading-none transition-colors',
                    isSearchMatchModeActive
                        ? 'w-auto bg-[var(--app-subtle-bg)] px-1.5 text-[var(--app-link)]'
                        : 'w-10 shrink-0 justify-center text-[var(--app-hint)] hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]'
                )}
            >
                <MinusCircleIcon className="h-4 w-4 shrink-0" />
                {isSearchMatchModeActive ? (
                    <>
                        <span className="shrink-0 whitespace-nowrap leading-none">
                            {t(`sessions.search.scope.${searchMatchMode}`)}
                        </span>
                        <ChevronDownIcon className={cn(
                            'h-3.5 w-3.5 shrink-0 transition-transform duration-200',
                            searchMatchModeOpen && 'rotate-180'
                        )} />
                    </>
                ) : null}
            </button>
            {searchMatchModeOpen ? (
                <div className="absolute left-0 top-full z-30 mt-1 flex w-max min-w-full flex-col gap-0.5 overflow-hidden rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] p-0.5 shadow-lg">
                    {(['default', 'exclude'] as const).map(mode => (
                        <button
                            key={mode}
                            type="button"
                            aria-pressed={searchMatchMode === mode}
                            onClick={() => {
                                props.onSearchMatchModeChange?.(mode)
                                setSearchMatchModeOpen(false)
                                inputRef.current?.focus()
                            }}
                            className={cn(
                                'flex min-h-8 w-full items-center justify-center whitespace-nowrap rounded-md px-2 py-0.5 text-center text-sm leading-none transition-colors',
                                searchMatchMode === mode
                                    ? 'bg-[var(--app-subtle-bg)] text-[var(--app-fg)]'
                                    : 'text-[var(--app-hint)] hover:text-[var(--app-fg)]'
                            )}
                        >
                            {t(`sessions.search.scope.${mode}`)}
                        </button>
                    ))}
                </div>
            ) : null}
        </div>
    ) : null

    if (!props.expanded) {
        const hasTextQuery = props.value.length > 0
        const collapsedLabel = hasTextQuery ? searchLabel + ': ' + props.value : searchLabel
        // Idle: shrink-0 so the icon does not crush under neighbors (#2039).
        // Active query: maxWidth reserves machine menu + More before the 9rem
        // chip can take ~240px and shove More off a 320px / 130% row (#2040).
        const chromeFloor = hasTextQuery && props.chromeMinPx && props.chromeMinPx > 0
            ? props.chromeMinPx
            : 0
        const reservedCap = hasTextQuery && props.maxWidthPx && props.maxWidthPx > 0
            ? Math.max(props.maxWidthPx, chromeFloor)
            : 0
        return (
            <div
                ref={props.searchRef}
                data-testid="session-list-search"
                data-expanded="false"
                style={chromeFloor > 0 || reservedCap > 0
                    ? {
                        ...(chromeFloor > 0 ? { minWidth: chromeFloor } : {}),
                        ...(reservedCap > 0 ? { maxWidth: reservedCap } : {}),
                    }
                    : undefined}
                className={cn(
                    'relative flex max-w-full flex-nowrap items-center gap-1',
                    // Query text shrinks. minWidth is the icon/clear floor
                    // so a flex-1 actions box cannot crush those hit targets.
                    hasTextQuery ? 'min-w-0 max-w-full shrink' : 'shrink-0'
                )}
            >
                <div className={cn(
                    'relative flex min-w-0 items-center rounded-full transition-colors',
                    hasTextQuery
                        // Keep the query and its clear action inside the same compact chip.
                        // Cap stays modest so [chip][⋯] fits a 320px phone (#2039 Major).
                        ? 'max-w-[9rem] bg-[var(--app-chat-user-chip-bg)] text-[var(--app-chat-user-chip-fg)]'
                        : 'shrink-0'
                )}>
                    <button
                        ref={collapsedButtonRef}
                        type="button"
                        onClick={() => props.onExpandedChange(true)}
                        className={cn(
                            'relative flex min-h-[40px] items-center gap-1 transition-colors',
                            hasTextQuery
                                ? 'min-w-0 flex-1 rounded-l-full bg-[var(--app-chat-user-chip-bg)] px-2 py-1 text-[var(--app-chat-user-chip-fg)] hover:opacity-90'
                                : 'min-w-[40px] shrink-0 rounded-full p-2 text-[var(--app-hint)] hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]'
                        )}
                        title={collapsedLabel}
                        aria-label={collapsedLabel}
                    >
                        <span
                            data-toolbar-chrome=""
                            data-search-scope={hasTextQuery ? searchMode : undefined}
                            className="inline-flex shrink-0"
                        >
                            {/*
                              * The applying chip keeps the scope glyph so a content-scoped
                              * query stays readable once the field collapses. Idle (no
                              * query) stays a magnifier: there is no scope in effect yet,
                              * and this is also the button that opens search.
                              */}
                            {hasTextQuery && searchMode === 'content'
                                ? <ScopeContentIcon className="h-5 w-5 shrink-0" />
                                : <SearchIcon className="h-5 w-5 shrink-0" />}
                        </span>
                        {hasTextQuery ? (
                            <span className="min-w-0 truncate text-xs font-medium">{props.value}</span>
                        ) : null}
                    </button>
                    {hasTextQuery ? (
                        <button
                            type="button"
                            onClick={() => {
                                props.onChange('')
                                collapsedButtonRef.current?.focus()
                            }}
                            data-toolbar-chrome=""
                            className="flex h-10 w-10 min-h-[40px] min-w-[40px] shrink-0 items-center justify-center rounded-r-full bg-[var(--app-chat-user-chip-action-bg)] text-[var(--app-chat-user-chip-action-fg)] transition-colors hover:text-[var(--app-chat-user-chip-action-hover-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] focus-visible:ring-inset"
                            title={t('sessions.search.clear')}
                            aria-label={t('sessions.search.clear')}
                        >
                            <XIcon className="h-4 w-4" />
                        </button>
                    ) : null}
                </div>

                {showDateFilter ? renderDateButton('standalone') : null}
                {showDateFilter ? datePicker : null}

            </div>
        )
    }

    return (
        <div
            ref={props.searchRef}
            data-testid="session-list-search"
            data-expanded="true"
            className="relative min-w-0 flex-1"
            onBlur={(event) => {
                if (props.keepExpandedOnBlur) return
                const related = event.relatedTarget as Element | null
                // The scope FueCallout portals to document.body, so it's
                // never a DOM descendant of this container — without this
                // check, focusing its "Got it" button reads as focus leaving
                // and collapses the search bar out from under it.
                if (related?.closest('[data-fue-callout]')) return
                // The blocked controls sit beside this container, not inside
                // it, so moving focus onto them read as focus leaving: the bar
                // collapsed and unmounted the button BEFORE the click
                // dispatched, swallowing it, and tabbing across from the field
                // lost the focused control the same way. They share the search
                // field's focus boundary instead (#1717).
                if (related?.closest('[data-search-focus-boundary]')) return
                if (!event.currentTarget.contains(related as Node | null)) {
                    props.onExpandedChange(false)
                }
            }}
        >
            <div className="relative flex min-h-12 min-w-0 items-stretch rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] transition-colors focus-within:border-[var(--app-link)]">
                <div className="pointer-events-none flex shrink-0 items-center pl-2 text-[var(--app-hint)]">
                    <SearchIcon className="h-5 w-5" />
                </div>
                {renderSearchScope()}
                {renderSearchMatchMode()}
                <input
                    ref={inputRef}
                    type="search"
                    value={props.value}
                    onChange={(event) => props.onChange(event.target.value)}
                    onKeyDown={props.onSearchKeyDown}
                    onKeyUp={props.onSearchKeyUp}
                    placeholder={searchMode === 'content'
                        ? t('sessions.search.content.placeholder')
                        : t('sessions.search.placeholder')}
                    aria-label={searchLabel}
                    title={searchLabel}
                    className="min-w-0 flex-1 appearance-none bg-transparent px-2 py-1.5 text-sm text-[var(--app-fg)] outline-none placeholder:text-[var(--app-hint)] [text-overflow:ellipsis] [&::-webkit-search-cancel-button]:hidden [&::-webkit-search-decoration]:hidden"
                />

                {showDateFilter ? renderDateButton('embedded') : null}

                {props.value ? (
                    <button
                        type="button"
                        onClick={() => {
                            props.onChange('')
                            inputRef.current?.focus()
                        }}
                        className="session-list-search-clear-endcap flex min-h-[48px] min-w-[48px] shrink-0 items-center justify-center border-l border-[var(--app-border)] bg-[var(--app-subtle-bg)] text-[var(--app-hint)] transition-colors hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] focus-visible:ring-inset"
                        title={t('sessions.search.clear')}
                        aria-label={t('sessions.search.clear')}
                    >
                        <XIcon className="h-5 w-5" />
                    </button>
                ) : null}
            </div>

            {showDateFilter ? datePicker : null}

        </div>
    )
}

/**
 * Shows the typed text at once. The list follows in a transition, so that
 * rendering hundreds of matches cannot hold up the next key press.
 */
function SessionSearchField({ latestSearch, onCatchUp, ...props }: Omit<ComponentProps<typeof SessionListSearch>, 'value'> & {
    latestSearch: RefObject<{ query: string }>
    /** Does nothing if the list already shows the latest search. */
    onCatchUp: () => void
}) {
    const [, showTypedText] = useReducer((revision: number) => revision + 1, 0)
    const search = latestSearch.current
    const catchUp = useEffectEvent(onCatchUp)

    useEffect(() => {
        // On a slow device, the transition can take seconds: The browser draws
        // frames in between, and updates elsewhere in the app restart it.
        const timer = setTimeout(() => catchUp(), SEARCH_CATCH_UP_LIMIT_MS)
        return () => clearTimeout(timer)
    }, [search])

    return (
        <SessionListSearch
            {...props}
            value={search.query}
            onChange={(value) => {
                // Message search renders few rows, and must drop those of the old query at once.
                if (props.searchMode === 'content') props.onChange(value)
                else startTransition(() => props.onChange(value))
                showTypedText()
            }}
        />
    )
}

// A row with an open menu or dialog holds its collapsed panel mounted.
const CollapsiblePanelHoldContext = createContext<((held: boolean) => void) | null>(null)
/**
 * Lets a row declare that its dismissal dialog is open.
 *
 * `CollapsiblePanelHoldContext` does NOT cover this: it gates whether a panel's
 * children render while the panel collapses, but a row removed from
 * `blockedSectionSessions` by a filter is not among those children at all, so
 * there is nothing for the hold to keep alive. The jump exemption has to be
 * withheld explicitly instead.
 */
const BlockedDialogHoldContext = createContext<((sessionId: string | null) => void) | null>(null)

/**
 * Opening the Mark-unblocked dialog hands its target UP to `SessionList`
 * rather than rendering it on the row (#1717).
 *
 * The row is not a stable place for it: a reply from another client clears the
 * blocker, the row moves out of the Blocked section on the next session
 * update, React unmounts it — and the dialog goes with it, discarding a reason
 * the operator was part-way through typing. `SessionList` outlives any row
 * movement, so the dialog and the draft inside it survive.
 */
export type UnblockDialogTarget = {
    sessionId: string
    title: string
    at: number
    key: string
    label: string | null
    note: string | null
}
const UnblockDialogRequestContext = createContext<((target: UnblockDialogTarget) => void) | null>(null)
/** Which row, if any, currently has the dismissal dialog open against it. */
const BlockedDialogOpenContext = createContext<string | null>(null)
const CollapsiblePanelOpenContext = createContext(true)

type QuickUnpinFocusTarget = {
    sessionId: string
    pending: boolean
    /** The list has shown the row unpinned; until then it is still in its old place. */
    unpinned: boolean
}
const QuickUnpinFocusContext = createContext<{ current: QuickUnpinFocusTarget | null } | null>(null)
const QUICK_ACTION_BUTTON_CLASS_NAME = 'flex h-7 w-7 items-center justify-center rounded-md text-[var(--app-hint)] transition-colors hover:bg-[var(--app-bg)] hover:text-[var(--app-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] disabled:cursor-wait'

// Collapsed rows unmount after the close transition; mounted-but-hidden rows
// would otherwise re-render on every session or machine update.
function CollapsiblePanel(props: { open: boolean; children: ReactNode }) {
    const [settled, setSettled] = useState(!props.open)
    const [holds, setHolds] = useState(0)
    const hold = useCallback((held: boolean) => setHolds((count) => count + (held ? 1 : -1)), [])
    if (props.open && settled) {
        setSettled(false)
    }
    return (
        <div
            className="collapsible-panel"
            data-open={props.open || undefined}
            onTransitionEnd={(event) => {
                if (!props.open && event.target === event.currentTarget) {
                    setSettled(true)
                }
            }}
        >
            <div className="collapsible-inner">
                <CollapsiblePanelOpenContext.Provider value={props.open}>
                    <CollapsiblePanelHoldContext.Provider value={hold}>
                        {!settled || holds > 0 ? props.children : null}
                    </CollapsiblePanelHoldContext.Provider>
                </CollapsiblePanelOpenContext.Provider>
            </div>
        </div>
    )
}

const SESSION_PIN_MUTATION_KEY_PREFIX = sessionPinMutationKey(null)[0]
const SESSION_ARCHIVE_MUTATION_KEY_PREFIX = sessionArchiveMutationKey(null)[0]
// Subscribe at the list level rather than inside each SessionItem row so
// mutation cache notifications stay O(1) instead of scaling with row count.
// Reading from the shared mutation cache also preserves spinners when a row
// remounts across sections (e.g. leaving Pinned or Active) before settling.
function usePendingSessionQuickActions() {
    const pendingKeys = useMutationState({
        filters: {
            status: 'pending',
            predicate: (mutation) => {
                const key = mutation.options.mutationKey
                if (key?.length !== 2 || typeof key[1] !== 'string') return false
                return key[0] === SESSION_ARCHIVE_MUTATION_KEY_PREFIX
                    || key[0] === sessionReopenMutationPrefix[0]
                    || (key[0] === SESSION_PIN_MUTATION_KEY_PREFIX && mutation.state.variables === 'none')
            },
        },
        select: (mutation) => mutation.options.mutationKey as readonly [string, string],
    })

    return useMemo(() => {
        const quickUnpinPendingIds = new Set<string>()
        const quickArchivePendingIds = new Set<string>()
        const reopeningIds = new Set<string>()
        for (const [action, id] of pendingKeys) {
            if (action === SESSION_PIN_MUTATION_KEY_PREFIX) quickUnpinPendingIds.add(id)
            if (action === SESSION_ARCHIVE_MUTATION_KEY_PREFIX) quickArchivePendingIds.add(id)
            if (action === sessionReopenMutationPrefix[0]) reopeningIds.add(id)
        }
        return { quickUnpinPendingIds, quickArchivePendingIds, reopeningIds }
    }, [pendingKeys])
}

type SessionItemProps = {
    getSelectedSessionId: () => string | null | undefined
    onRequestDelete: (session: SessionSummary) => void
    session: SessionSummary
    onSelect: (sessionId: string, targetMessageId?: string, targetMessageQuery?: string, pendingRequestId?: string) => void
    showPath?: boolean
    api: ApiClient | null
    features: FeaturesResponse | null
    prNowMs: number
    titleSuggestionAvailable?: boolean
    selected?: boolean
    showDetailedStatus?: boolean
    inRunningSection?: boolean
    projectLabel?: string
    machineLabel?: string
    contentSnippet?: string
    contentSearchTruncated?: boolean
    targetMessageId?: string
    targetMessageQuery?: string
    lastSeenVersion: number
    /** Brief ring after jump-to-next-blocked, so the row the list travelled to
     *  is obvious once the scroll settles. */
    flashHighlight?: boolean
    /** Stopped rows show the stop time they are ordered by (Active first). */
    showStoppedTime?: boolean
    /** Leader of a session group: its members, folded under this row. */
    groupSummary?: SessionGroupRowSummary
    /** Every member of the group this row leads, for the dissolve action. */
    groupMembers?: readonly SessionSummary[]
    onToggleGroup?: (leaderId: string, open: boolean) => void
    quickUnpinPending: boolean
    reopening: boolean
    quickArchivePending: boolean
}

/**
 * The folded member list a leader row reports on its second line. `open` is
 * null when no member is nested here (all pinned elsewhere or filtered out).
 */
type SessionGroupRowSummary = {
    memberCount: number
    waiting: number
    working: number
    unread: number
    open: boolean | null
}

function shallowEqualExcept<T extends object>(previous: T, next: T, ...ignored: Array<keyof T>): boolean {
    if (previous === next) return true
    const keys = Object.keys(previous) as Array<keyof T>
    return keys.length === Object.keys(next).length
        && keys.every(key => Object.hasOwn(next, key)
            && (ignored.includes(key) || Object.is(previous[key], next[key])))
}

function sameGroupSummary(previous?: SessionGroupRowSummary, next?: SessionGroupRowSummary): boolean {
    if (!previous || !next) return previous === next
    return shallowEqualExcept(previous, next)
}

/**
 * A group leader's second line: how many members are folded under it and what
 * they are doing. A sibling of the row button (not nested inside it), aligned
 * with the title column, so it toggles the member list on its own.
 */
function GroupSummaryLine(props: {
    leaderId: string
    summary: SessionGroupRowSummary
    onToggle?: (leaderId: string, open: boolean) => void
}) {
    const { t } = useTranslation()
    const { leaderId, summary, onToggle } = props
    const countLabel = summary.memberCount === 1
        ? t('sessions.members.countOne')
        : t('sessions.members.count', { n: summary.memberCount })
    const content = (
        <>
            <span className="truncate">{countLabel}</span>
            {summary.waiting > 0 ? (
                <span className="shrink-0 text-[var(--app-badge-warning-text)]">
                    · {t('sessions.members.waiting', { n: summary.waiting })}
                </span>
            ) : null}
            {summary.working > 0 ? (
                <span className="shrink-0 text-[var(--app-badge-success-text)]">
                    · {t('sessions.members.working', { n: summary.working })}
                </span>
            ) : null}
            {summary.unread > 0 ? (
                <span className="shrink-0 text-[var(--app-link)]">
                    · {t('sessions.members.unread', { n: summary.unread })}
                </span>
            ) : null}
        </>
    )
    // Indented past the agent icon (row padding + icon + gap) to the title column.
    return (
        <div className="mt-0 flex min-w-0 basis-full pb-1.5 pl-[2.75rem] pr-2" data-testid="session-group-summary">
            {summary.open === null ? (
                <span className="flex min-w-0 items-center gap-1 text-xs text-[var(--app-hint)]">
                    {content}
                </span>
            ) : (
                <button
                    type="button"
                    aria-expanded={summary.open}
                    onClick={() => onToggle?.(leaderId, summary.open === true)}
                    className="-mx-1 flex min-w-0 items-center gap-1 rounded px-1 py-0.5 text-left text-xs text-[var(--app-hint)] transition-colors hover:text-[var(--app-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"
                >
                    {content}
                    <ChevronIcon className="h-3 w-3 shrink-0" collapsed={!summary.open} />
                </button>
            )}
        </div>
    )
}

const SessionItem = memo(function SessionItem(props: SessionItemProps) {
    const { t } = useTranslation()
    const addToast = useAddToast()
    const {
        session: s,
        onSelect,
        showPath = true,
        api,
        features,
        prNowMs,
        titleSuggestionAvailable = false,
        selected = false,
        showDetailedStatus = false,
        inRunningSection = false,
        projectLabel,
        machineLabel,
        contentSnippet,
        contentSearchTruncated,
        targetMessageId,
        targetMessageQuery,
        lastSeenVersion,
        flashHighlight = false,
        showStoppedTime = false,
        groupSummary,
        groupMembers,
        onToggleGroup,
        quickUnpinPending,
        reopening,
        quickArchivePending
    } = props
    const { haptic, isTouch } = usePlatform()
    const [menuOpen, setMenuOpen] = useState(false)
    const actionMenuId = useId()
    const [menuAnchorPoint, setMenuAnchorPoint] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
    const [renameOpen, setRenameOpen] = useState(false)
    const [linkPrOpen, setLinkPrOpen] = useState(false)
    const [exportOpen, setExportOpen] = useState(false)
    const [archiveOpen, setArchiveOpen] = useState(false)
    const [dissolveOpen, setDissolveOpen] = useState(false)
    const [moveOpen, setMoveOpen] = useState(false)
    const [ungroupOpen, setUngroupOpen] = useState(false)
    const [regrouping, setRegrouping] = useState(false)
    const queryClient = useQueryClient()
    const githubPrAwarenessEnabled = Boolean(features?.githubPrAwareness.enabled)
    const prChipDisplay = features?.prChipDisplay
    const forkFlow = useForkFlow({
        session: s,
        api: api!,
        onForked: (childSessionId) => onSelect(childSessionId)
    })
    const forkFlowOpen = forkFlow.flowOpen
    const pendingRequestPressedRef = useRef(false)
    const rowRef = useRef<HTMLDivElement>(null)
    const rowButtonRef = useRef<HTMLButtonElement>(null)
    useLayoutEffect(() => {
        const row = rowRef.current
        if (!row) return
        const refs = row.querySelector<HTMLElement>(':scope > .session-row-refs')
        const apply = () => {
            const width = refs ? Math.ceil(refs.getBoundingClientRect().width) : 0
            // Cap the reserved padding so a wide glyph+number chip cannot
            // claim the entire metadata line and sit on top of the todo count.
            const capped = width > 0
                ? Math.min(width + 8, Math.max(48, Math.floor(row.clientWidth * 0.4)))
                : 0
            row.style.setProperty('--session-row-ref-reserve', capped > 0 ? `${capped}px` : '0px')
        }
        apply()
        if (!refs || typeof ResizeObserver === 'undefined') return
        const observer = new ResizeObserver(apply)
        observer.observe(refs)
        return () => observer.disconnect()
    })
    const quickUnpinFocusRef = useContext(QuickUnpinFocusContext)
    const panelOpen = useContext(CollapsiblePanelOpenContext)
    const requestUnblockDialog = useContext(UnblockDialogRequestContext)
    // The dialog itself lives in `SessionList` so it outlives this row moving
    // between sections; the row only reports whether one is open against it,
    // which `overlayOpen` below needs.
    const unblockOpen = useContext(BlockedDialogOpenContext) === s.id
    const {
        status: cursorChatStoreStatus,
        isApplicable: cursorChatStoreApplicable,
        error: cursorChatStoreError,
        isLoading: cursorChatStoreLoading,
    } = useCursorChatStoreStatus({
        api,
        session: s,
        enabled: menuOpen
    })
    const cursorReopenGate = resolveCursorReopenGate({
        applicable: cursorChatStoreApplicable,
        onDisk: cursorChatStoreStatus?.onDisk,
        error: cursorChatStoreError,
        isLoading: cursorChatStoreLoading,
    })
    const cursorReopenDisabledReason = cursorReopenGate.disabledReason === 'missing'
        ? t('session.action.reopenCursorMissing')
        : cursorReopenGate.disabledReason === 'checking'
            ? t('session.action.reopenCursorChecking')
            : undefined
    const cursorReopenUnverifiedHint = cursorReopenGate.probeUnverified
        ? t('session.action.reopenCursorUnverified')
        : undefined

    const { archiveSession, reopenSession, renameSession, upsertExternalRef, removePrimaryExternalRef, suggestSessionTitle, updateSessionSummary, setPinMode, acknowledgeBlocked, isPending } = useSessionActions(
        api,
        s.id,
        s.metadata?.flavor ?? null
    )
    const holdPanel = useContext(CollapsiblePanelHoldContext)
    // `unblockOpen` belongs here with the other dialogs: without it, a row
    // revealed by the jump exemption unmounted two seconds later and took the
    // open Mark-unblocked dialog with it, mid-entry.
    const overlayOpen = menuOpen || renameOpen || linkPrOpen || exportOpen || archiveOpen || dissolveOpen || moveOpen || ungroupOpen || forkFlowOpen || unblockOpen
    useEffect(() => {
        if (!overlayOpen || !holdPanel) return
        holdPanel(true)
        return () => holdPanel(false)
    }, [overlayOpen, holdPanel])

    const handleSetPinMode = async (mode: 'none' | 'project' | 'global') => {
        try {
            await setPinMode(mode)
        } catch (error) {
            addToast({
                title: t('session.action.pinFailed'),
                body: error instanceof Error ? error.message : t('dialog.error.default'),
                sessionId: s.id,
                url: `/sessions/${s.id}`
            })
        }
    }

    const regroup = async (action: 'leave' | 'ungroup') => {
        setRegrouping(true)
        try {
            await api?.changeSessionGroup(s.id, { action })
            void queryClient.invalidateQueries({ queryKey: queryKeys.sessions })
        } catch (error) {
            addToast({
                title: t('session.action.groupFailed'),
                body: apiErrorMessage(error, t('dialog.error.default')),
                sessionId: s.id,
                url: `/sessions/${s.id}`
            })
        } finally {
            setRegrouping(false)
        }
    }

    const handleReopen = async () => {
        // An archive toast can outlive its row, so check the shared state at click time.
        if (composerDraftWasHandedOff(s.id)) return
        let targetId: string
        try {
            const result = await reopenSession((id) => {
                retargetSharePendingTransfer(s.id, id)
                return transferComposerDraftThenNavigate(s.id, id, () => {
                    if (props.getSelectedSessionId() === s.id) onSelect(id)
                })
            })
            if (!result) return
            targetId = result.sessionId
        } catch (error) {
            const feedback = reopenErrorFeedback(error, t)
            addToast({
                title: `${sessionName} · ${feedback.title}`,
                body: feedback.description,
                sessionId: '', url: ''
            })
            return
        }

        const currentId = props.getSelectedSessionId()
        addToast({
            title: t('session.reopen.success'),
            body: sessionName,
            sessionId: '', url: '',
            action: currentId === s.id || currentId === targetId ? undefined : {
                label: t('session.reopen.enter'),
                onClick: () => onSelect(targetId)
            }
        })
    }

    const isPinned = Boolean(s.pinned || s.globalPinned)
    // The row can lose its pinned flags before the unpin request settles;
    // keep the spinner until it does.
    const showQuickUnpin = isPinned || quickUnpinPending
    const handleQuickUnpin = async (event: MouseEvent<HTMLButtonElement>) => {
        const hadFocus = rowRef.current?.contains(document.activeElement) ?? false
        let focusTarget: QuickUnpinFocusTarget | null = null
        // A later unpin installs its own target, which this one must not clear.
        const dropFocusTarget = () => {
            if (focusTarget && quickUnpinFocusRef?.current === focusTarget) {
                quickUnpinFocusRef.current = null
            }
        }
        if (event.detail === 0 && hadFocus && quickUnpinFocusRef) {
            focusTarget = { sessionId: s.id, pending: true, unpinned: false }
            quickUnpinFocusRef.current = focusTarget
            // Keep focus on the row button before disabling or removing the
            // unpin button drops focus to document.body.
            rowButtonRef.current?.focus({ preventScroll: true })
        }
        try {
            const { pinnedAfterRefresh } = await setPinMode('none')
            if (focusTarget) {
                focusTarget.pending = false
                // Re-pinned elsewhere, or the refresh failed: stop following,
                // so a much later unpin cannot open a section or move focus.
                void pinnedAfterRefresh.then((pinned) => {
                    if (pinned) dropFocusTarget()
                })
            }
        } catch (error) {
            dropFocusTarget()
            addToast({
                title: t('session.action.pinFailed'),
                body: error instanceof Error ? error.message : t('dialog.error.default'),
                sessionId: s.id,
                url: `/sessions/${s.id}`
            })
        }
    }

    useLayoutEffect(() => {
        const target = quickUnpinFocusRef?.current
        if (!target || target.sessionId !== s.id) return
        const activeEl = document.activeElement
        const activeRowId = activeEl instanceof Element
            ? activeEl.closest('[data-session-row-id]')?.getAttribute('data-session-row-id')
            : null
        if (activeEl && activeEl !== document.body && activeRowId !== s.id) {
            quickUnpinFocusRef.current = null
            return
        }
        if (!panelOpen || rowRef.current?.closest('.collapsible-panel:not([data-open])')) {
            return
        }
        if (activeEl !== rowButtonRef.current) {
            rowButtonRef.current?.focus({ preventScroll: true })
        }
    }, [s.id, isPinned, quickUnpinPending, quickUnpinFocusRef, panelOpen])

    // Hover archive: an idle session archives in one click with a Reopen toast;
    // one that is replying, waiting on approval or running background work
    // still goes through the confirmation, since archiving stops its agent.
    const archiveNeedsConfirmation = s.thinking || s.pendingRequestsCount > 0 || (s.backgroundTaskCount ?? 0) > 0
    // The row can turn inactive before the archive request settles (the hub
    // still confirms cleanup); keep the spinner until it does.
    const canArchive = canArchiveSession(s)
    const showQuickArchive = s.active || quickArchivePending
    const quickActionCount = (showQuickUnpin ? 1 : 0) + (showQuickArchive ? 1 : 0)
    const hasQuickAction = quickActionCount > 0
    const handleQuickArchive = async () => {
        if (archiveNeedsConfirmation) {
            setArchiveOpen(true)
            return
        }
        try {
            await archiveSession()
            addToast({
                title: t('session.archived.title'),
                body: getSessionTitle(s),
                sessionId: s.id,
                url: `/sessions/${s.id}`,
                action: {
                    label: t('session.action.reopen'),
                    onClick: () => void handleReopen()
                }
            }, archiveToastId(s.id))
        } catch (error) {
            addToast({
                title: t('dialog.archive.error'),
                body: error instanceof Error ? error.message : t('dialog.error.default'),
                sessionId: s.id,
                url: `/sessions/${s.id}`
            })
        }
    }

    const supportsCurrentFork = s.active && getSessionListFork(s.metadata?.flavor) === 'current'
        && s.metadata?.conversationHistory?.forkCurrent === true
    const supportsArchivedFork = !s.active && getArchivedFork(s.metadata?.flavor) === 'codex-runner'
        && s.metadata?.lifecycleState === 'archived'
        && Boolean(s.metadata.agentSessionId && s.metadata.machineId)
    const supportsCompletedFork = s.metadata?.conversationHistory?.forkLatestCompleted === true
    const forkDisabledReason = supportsCurrentFork && s.thinking && !supportsCompletedFork ? t(s.metadata?.conversationHistory?.forkLatestCompleted === false ? 'session.action.forkNoCompleted' : 'session.action.forkRunning') : undefined

    const longPressHandlers = useLongPress({
        onLongPress: (point) => {
            haptic.impact('medium')
            setMenuAnchorPoint(point)
            setMenuOpen(true)
        },
        onClick: () => {
            if (!menuOpen) {
                const pendingRequestId = pendingRequestPressedRef.current
                    ? s.pendingRequests?.[0]?.id
                    : undefined
                pendingRequestPressedRef.current = false
                if (pendingRequestId) {
                    onSelect(s.id, undefined, undefined, pendingRequestId)
                } else {
                    onSelect(s.id, targetMessageId, targetMessageQuery)
                }
            }
        },
        threshold: 500
    })

    const handleRowKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
        if (event.defaultPrevented || event.target !== event.currentTarget || !selected) return
        const pendingRequestId = s.pendingRequests?.[0]?.id
        if (!pendingRequestId || (event.key !== 'Enter' && event.key !== ' ')) return
        event.preventDefault()
        onSelect(s.id, undefined, undefined, pendingRequestId)
    }
    const sessionName = getSessionTitle(s)
    // Read only while the menu is open: it consults the unconfirmed-archive store.
    const canDissolve = menuOpen && api && groupMembers && groupMembers.length > 0
        ? canDissolveGroup(s, groupMembers, api.getReadStateScope?.() ?? null, api.hubClock?.now() ?? Date.now())
        : false
    const leadsGroup = Boolean(groupMembers?.length)
    useEffect(() => {
        // Another client emptied the group: do not reopen with the next member.
        if (!leadsGroup) {
            setDissolveOpen(false)
            setUngroupOpen(false)
        }
    }, [leadsGroup])
    // An unconfirmed dissolve is stored under its leader, so moving a session
    // that still owes a retry would lose it.
    const canRegroup = menuOpen && api
        ? !hasUnconfirmedDissolve(
            api.getReadStateScope?.() ?? null,
            leadsGroup ? s.id : s.metadata?.groupLeaderId ?? s.id,
            [s, ...(groupMembers ?? [])]
        )
        : false
    const primaryPrRef = getPrimaryGithubPrRef(s.metadata?.externalRefs)
    const linkedPr = useMemo(() => {
        if (!githubPrAwarenessEnabled || !primaryPrRef) return null
        const profile = prChipDisplay ?? DEFAULT_PR_CHIP_DISPLAY
        const display = resolveGithubPrChipDisplay(primaryPrRef, profile, prNowMs)
        const parts = formatGithubPrChipDetailParts(primaryPrRef, display, t)
        return {
            glyph: parts.glyph,
            detail: parts.detail,
            href: primaryPrRef.url
        }
    }, [githubPrAwarenessEnabled, primaryPrRef, prChipDisplay, prNowMs, t])
    const attention = useMemo(
        () => showDetailedStatus
            ? classifySessionAttention(s, {
                selected,
                lastSeenAt: getSessionLastSeenAt(s.id),
                manualUnreadAt: getSessionManualUnreadAt(s.id, s.readState)
            })
            : null,
        [s, selected, showDetailedStatus, lastSeenVersion]
    )
    // The rail lives on the button rather than inside SessionRowSummary so it
    // escapes the `opacity-50` disconnected-row treatment — a blocked agent
    // whose CLI dropped is precisely the one worth spotting.
    // Re-evaluated on a timer, not only when props change (#1717). Age is
    // computed at render, and a memoized row on an open list has no update
    // scheduled when its blocker crosses the 24h staleness deadline — so an
    // abandoned row kept its loud warning styling until something unrelated
    // happened to re-render it. The rail and the chip both read this one
    // value, so they cannot disagree about it.
    const [staleTick, setStaleTick] = useState(0)
    const blocked = useMemo(
        () => getSessionBlockedState(s, { now: Date.now() }),
        [s, staleTick]  // eslint-disable-line react-hooks/exhaustive-deps
    )
    const blockedAt = blocked?.at ?? null
    const blockedStale = blocked?.stale ?? false
    useEffect(() => {
        if (blockedAt === null || blockedStale) return
        const due = blockedAt + BLOCKED_NOTIFY_STALE_MS - Date.now()
        if (due <= 0) {
            setStaleTick((tick) => tick + 1)
            return
        }
        const timer = setTimeout(() => setStaleTick((tick) => tick + 1), due + 1)
        return () => clearTimeout(timer)
    }, [blockedAt, blockedStale])
    const hasScheduleTooltip = showDetailedStatus && s.futureScheduledMessageCount > 0
    const { attentionId, scheduleId, describedBy: ownedDescribedBy } = useSessionRowTooltipIds(
        Boolean(attention),
        hasScheduleTooltip
    )
    const urgentAttention = attention !== null
        && (attention.kind === 'permission' || attention.kind === 'input')
    const combinedTooltipId = urgentAttention && hasScheduleTooltip && attentionId
        ? `${attentionId}-combined`
        : undefined
    const describedBy = combinedTooltipId ?? ownedDescribedBy
    return (
        <>
            <div
                ref={rowRef}
                className="session-list-row relative w-full rounded-lg transition-colors"
                data-session-row-id={s.id}
                data-ref-chips={githubPrAwarenessEnabled && primaryPrRef ? 'pr' : undefined}
                data-quick-action-count={quickActionCount > 0 ? quickActionCount : undefined}
                data-quick-action-pending={quickArchivePending || quickUnpinPending ? '' : undefined}
            >
                <button
                    ref={rowButtonRef}
                    type="button"
                    {...longPressHandlers}
                    onKeyDown={handleRowKeyDown}
                    onPointerDownCapture={(event) => {
                        pendingRequestPressedRef.current = event.target instanceof Element
                            && event.target.closest('[data-session-pending-request-id]') !== null
                    }}
                    draggable={!isTouch && isMentionableSession(s)}
                    onDragStart={(event) => {
                        // Native drag swallows mouseup; stop the long-press menu.
                        longPressHandlers.onMouseLeave(event)
                        event.dataTransfer.setData(SESSION_MENTION_DRAG_MIME, JSON.stringify({ id: s.id, title: sessionName }))
                    }}
                    data-session-scroll-anchor
                    data-session-id={s.id}
                    data-search-result-key={JSON.stringify([s.id, targetMessageId ?? null])}
                    data-search-result-label={contentSnippet ? `${sessionName}: ${contentSnippet}` : sessionName}
                    data-session-blocked={blocked ? (blocked.stale ? 'stale' : 'active') : undefined}
                    className={cn(
                        // Upstream layout classes kept verbatim; pl-2.5 becomes pl-2
                        // because the blocked rail below adds the missing 2px.
                        // Selection highlight now lives in CSS, keyed off
                        // aria-current on this element (upstream), so no inline
                        // selected/bg class or duplicate transition-colors here.
                        'session-list-item session-row-control group/session-row flex min-w-0 flex-1 flex-col gap-1 py-2 pl-2 pr-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] select-none rounded-lg',
                        // Reserve the rail width on every row so blocked rows do
                        // not shift their neighbours when the flag appears.
                        'border-l-2',
                        blocked && blocked.stale
                            ? 'border-[var(--app-hint)]'
                            : blocked && sessionBlockedIsError(blocked)
                                ? 'border-[var(--app-badge-error-text)]'
                                : blocked
                                    ? 'border-[var(--app-badge-warning-text)]'
                                    : 'border-transparent',
                        flashHighlight ? 'ring-2 ring-[var(--app-badge-warning-text)]' : ''
                    )}
                    style={{ WebkitTouchCallout: 'none' }}
                    aria-current={selected ? 'page' : undefined}
                    aria-controls={menuOpen ? actionMenuId : undefined}
                    aria-describedby={describedBy}
                >
                    <SessionRowSummary
                        session={s}
                        showPath={showPath}
                        showDetailedStatus={showDetailedStatus}
                        selected={selected}
                        nestedTooltips
                        attentionTooltipId={attentionId}
                        lastSeenVersion={lastSeenVersion}
                        scheduleTooltipId={scheduleId}
                        combinedTooltipId={combinedTooltipId}
                        githubPrAwarenessEnabled={githubPrAwarenessEnabled}
                        showPrChip={!(githubPrAwarenessEnabled && primaryPrRef)}
                        prChipDisplay={prChipDisplay}
                        prNowMs={prNowMs}
                        inRunningSection={inRunningSection}
                        projectLabel={projectLabel}
                        machineLabel={machineLabel}
                        contentSnippet={contentSnippet}
                        contentSearchTruncated={contentSearchTruncated}
                        trailingClassName={hasQuickAction ? 'session-row-trailing' : undefined}
                        showStoppedTime={showStoppedTime}
                    />
                    {reopening ? <Spinner size="sm" label={t('session.reopen.pending')} className="text-[var(--app-link)]" /> : null}
                </button>
                {githubPrAwarenessEnabled && primaryPrRef ? (
                    <div
                        data-testid="session-pr-chip-wrap"
                        className="session-row-refs flex min-w-0 max-w-[40%] items-center overflow-visible pr-2"
                    >
                        <SessionPrChip
                            refs={s.metadata?.externalRefs}
                            displayProfile={prChipDisplay}
                            nowMs={prNowMs}
                            interactive
                        />
                    </div>
                ) : null}
                {hasQuickAction ? (
                    <div className="session-row-quick-action absolute right-1 top-1.5 items-center gap-0.5">
                        {showQuickUnpin ? (
                            <button
                                type="button"
                                className={QUICK_ACTION_BUTTON_CLASS_NAME}
                                aria-label={t('session.action.unpin')}
                                title={t('session.action.unpin')}
                                disabled={quickUnpinPending}
                                onClick={(event) => void handleQuickUnpin(event)}
                            >
                                {quickUnpinPending
                                    ? <LoaderIcon className="h-4 w-4 animate-spin" />
                                    : <PinOffIcon className="h-4 w-4" />}
                            </button>
                        ) : null}
                        {showQuickArchive ? (
                            <button
                                type="button"
                                className={QUICK_ACTION_BUTTON_CLASS_NAME}
                                aria-label={t('session.action.archive')}
                                title={t('session.action.archive')}
                                disabled={quickArchivePending}
                                onClick={() => void handleQuickArchive()}
                            >
                                {quickArchivePending
                                    ? <LoaderIcon className="h-4 w-4 animate-spin" />
                                    : <ArchiveIcon className="h-4 w-4" />}
                            </button>
                        ) : null}
                    </div>
                ) : null}
                {groupSummary ? (
                    <GroupSummaryLine
                        leaderId={s.id}
                        summary={groupSummary}
                        onToggle={onToggleGroup}
                    />
                ) : null}
            </div>

            <SessionActionMenu
                menuId={actionMenuId}
                isOpen={menuOpen}
                onClose={() => setMenuOpen(false)}
                sessionId={s.id}
                sessionTitle={sessionName}
                sessionActive={s.active}
                canArchive={canArchive}
                sessionPinned={Boolean(s.pinned)}
                sessionGlobalPinned={Boolean(s.globalPinned)}
                onSetPinMode={(mode) => void handleSetPinMode(mode)}
                onRename={() => setRenameOpen(true)}
                onLinkPr={githubPrAwarenessEnabled ? () => setLinkPrOpen(true) : undefined}
                linkedPr={linkedPr}
                onExport={() => setExportOpen(true)}
                readTarget={s}
                onForkSession={api && ((supportsCurrentFork && (!s.thinking || supportsCompletedFork)) || supportsArchivedFork)
                    ? () => forkFlow.openFork()
                    : undefined}
                forkDisabledReason={forkDisabledReason}
                onMarkUnblocked={blocked
                    ? () => {
                        // Freeze identity AND copy together. Freezing only the
                        // timestamp let the dialog keep rendering a newer
                        // footer while confirming against the older one, so
                        // the operator read one blocker and dismissed another.
                        requestUnblockDialog?.({
                            sessionId: s.id,
                            title: sessionName,
                            at: blocked.at,
                            key: blocked.key,
                            label: t(getSessionBlockedLabelKey(blocked)),
                            note: blocked.note ?? null
                        })
                    }
                    : undefined}
                onArchive={() => setArchiveOpen(true)}
                onMoveToGroup={canRegroup && !leadsGroup ? () => setMoveOpen(true) : undefined}
                onLeaveGroup={canRegroup && !leadsGroup && s.metadata?.groupLeaderId ? () => void regroup('leave') : undefined}
                onUngroup={canRegroup && leadsGroup ? () => setUngroupOpen(true) : undefined}
                onDissolveGroup={canDissolve ? () => setDissolveOpen(true) : undefined}
                onReopen={cursorReopenDisabledReason ? undefined : () => void handleReopen()}
                reopenDisabledReason={reopening ? t('session.reopen.pending') : cursorReopenDisabledReason}
                reopenHint={cursorReopenUnverifiedHint}
                onDelete={() => props.onRequestDelete(s)}
                anchorPoint={menuAnchorPoint}
            />

            {forkFlow.preview ? (
                <ForkPreviewDialog
                    isOpen
                    view={forkFlow.preview.view}
                    prefixMayHaveMore={forkFlow.preview.view.prefixTruncated}
                    stale={forkFlow.stale}
                    loading={forkFlow.loading}
                    onCancel={forkFlow.closePreview}
                    onConfirm={forkFlow.confirmPreview}
                />
            ) : null}

            {forkFlow.legacyFallback ? (
                <ConfirmDialog
                    isOpen={true}
                    onClose={() => { if (!forkFlow.confirming) forkFlow.closePreview() }}
                    title={t('dialog.sessionFork.title')}
                    description={t(s.thinking && supportsCompletedFork ? 'dialog.sessionFork.completedDescription' : 'dialog.sessionFork.description')}
                    confirmLabel={t('dialog.sessionFork.confirm')}
                    confirmingLabel={t('dialog.sessionFork.confirming')}
                    isPending={forkFlow.confirming}
                    destructive
                    centerTitle
                    onConfirm={forkFlow.confirmLegacy}
                />
            ) : null}

            {forkFlow.errorMessage && !forkFlow.preview ? (
                <ConfirmDialog
                    isOpen={true}
                    onClose={forkFlow.closePreview}
                    title={t('dialog.sessionFork.title')}
                    description={forkFlow.errorMessage}
                    confirmLabel={forkFlow.errorWasConnectFailure ? t('button.retry') : t('dialog.reopen.dismiss')}
                    confirmingLabel={forkFlow.errorWasConnectFailure ? t('button.retry') : t('dialog.reopen.dismiss')}
                    isPending={forkFlow.loading}
                    hideCancel
                    keepOpenAfterConfirm={forkFlow.errorWasConnectFailure}
                    centerTitle
                    onConfirm={async () => {
                        if (forkFlow.errorWasConnectFailure) forkFlow.retryPreview()
                        else forkFlow.closePreview()
                    }}
                />
            ) : null}

            {renameOpen ? (
                <RenameSessionDialog
                    isOpen={true}
                    onClose={() => setRenameOpen(false)}
                    currentName={sessionName}
                    currentTitleLocked={s.metadata?.titleLocked === true}
                    sessionId={s.id}
                    onRename={renameSession}
                    onSuggestTitle={api && titleSuggestionAvailable ? suggestSessionTitle : undefined}
                    onUpdateSummary={api && titleSuggestionAvailable ? updateSessionSummary : undefined}
                    isPending={isPending}
                />
            ) : null}

            <LinkPrDialog
                isOpen={linkPrOpen}
                onClose={() => setLinkPrOpen(false)}
                currentPrimaryLabel={primaryPrRef ? `${primaryPrRef.repo}#${primaryPrRef.number}` : null}
                onUpsert={upsertExternalRef}
                onRemovePrimary={primaryPrRef ? removePrimaryExternalRef : undefined}
                isPending={isPending}
            />

            {exportOpen ? (
                <SessionExportDialog
                    isOpen={true}
                    onClose={() => setExportOpen(false)}
                    sessionId={s.id}
                    api={api}
                />
            ) : null}

            {archiveOpen ? (
                <ArchiveSessionDialog
                    isOpen={true}
                    onClose={() => setArchiveOpen(false)}
                    sessionId={s.id}
                    sessionName={sessionName}
                    active={s.active}
                    onConfirm={archiveSession}
                    isPending={isPending}
                />
            ) : null}

            {dissolveOpen && groupMembers ? (
                <DissolveGroupDialog
                    leader={s}
                    members={groupMembers}
                    leaderTitle={sessionName}
                    api={api}
                    onClose={() => setDissolveOpen(false)}
                />
            ) : null}

            {moveOpen && api ? (
                <MoveToGroupDialog
                    session={s}
                    api={api}
                    listSessions={prepareSidebarSessions}
                    onClose={() => setMoveOpen(false)}
                />
            ) : null}

            {ungroupOpen && api && groupMembers ? (
                <ConfirmDialog
                    isOpen={true}
                    onClose={() => setUngroupOpen(false)}
                    title={t('sessions.members.ungroup')}
                    description={t('dialog.ungroup.description', {
                        n: groupMembers.length,
                        archived: groupMembers.filter(member => member.metadata?.lifecycleState === 'archived').length,
                        name: sessionName
                    })}
                    confirmLabel={t('sessions.members.ungroup')}
                    confirmingLabel={t('dialog.ungroup.confirming')}
                    isPending={regrouping}
                    onConfirm={() => regroup('ungroup')}
                />
            ) : null}

        </>
    )
}, (previous, next) =>
    shallowEqualExcept(previous, next, 'session', 'groupSummary')
    && sameGroupSummary(previous.groupSummary, next.groupSummary)
    // The watermark orders REST and SSE updates in the cache. The row renders the job value.
    && shallowEqualExcept(previous.session, next.session, 'attachedJobUpdatedAt')
)

// Keep confirmation alive if clearing a meter moves or removes its sidebar row.
function SidebarDeleteDialog({ session, api, onClose }: {
    session: SessionSummary; api: ApiClient | null; onClose: () => void
}) {
    const { t } = useTranslation()
    const { deleteSession, isPending } = useSessionActions(api, session.id)
    return <DeleteSessionDialog isOpen api={api} sessionId={session.id} onClose={onClose}
        description={t('dialog.delete.description', { name: getSessionTitle(session) })}
        onConfirm={deleteSession} isPending={isPending} />
}

type PullToRefreshState = 'idle' | 'pulling' | 'ready'

const PULL_REFRESH_FEEDBACK_PX = 16
const PULL_REFRESH_TRIGGER_PX = 64

export function getPullToRefreshState(distancePx: number): PullToRefreshState {
    if (distancePx >= PULL_REFRESH_TRIGGER_PX) {
        return 'ready'
    }
    if (distancePx >= PULL_REFRESH_FEEDBACK_PX) {
        return 'pulling'
    }
    return 'idle'
}

export function getPullRefreshIndicatorRotation(state: PullToRefreshState): number {
    return state === 'ready' ? 180 : 0
}

function PullRefreshIcon(props: { rotation: number }) {
    return (
        <svg
            aria-hidden="true"
            className="h-4 w-4 shrink-0 transition-transform duration-200"
            viewBox="0 0 24 24"
            fill="none"
            style={{ transform: `rotate(${props.rotation}deg)` }}
        >
            <path d="M12 5v14M6 13l6 6 6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
    )
}

function SessionFilterError({ message, onRetry, compact }: {
    message: string
    onRetry?: () => Promise<unknown> | void
    compact?: boolean
}) {
    const { t } = useTranslation()
    return (
        <div role="alert" className={`flex items-center gap-2 px-4 text-center text-sm text-[var(--app-hint)] ${compact ? 'justify-center py-2' : 'flex-col py-8'}`}>
            {message}
            {onRetry ? (
                <button
                    type="button"
                    onClick={() => { void onRetry() }}
                    className="rounded-md px-2 py-1 text-[var(--app-link)] hover:bg-[var(--app-subtle-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"
                >
                    {t('sessions.filter.retry')}
                </button>
            ) : null}
        </div>
    )
}

// Reopen can outlive the source row and the sidebar can be hidden while switching chats.
export function ReopenStatus({ className }: { className?: string }) {
    const { t } = useTranslation()
    const reopening = useIsMutating({ mutationKey: sessionReopenMutationPrefix }) > 0
    if (!reopening) return null
    return (
        <div role="status" className={cn('shrink-0 px-3 py-1 text-xs text-[var(--app-link)]', className)}>
            {t('session.reopen.pending')}
        </div>
    )
}
export function SessionList(props: {
    sessions: SessionSummary[]
    onSelect: (sessionId: string, targetMessageId?: string, targetMessageQuery?: string, pendingRequestId?: string) => void
    onNewSession: () => void
    onNewSessionInDirectory?: (args: { machineId: string | null; directory: string }) => void
    onBrowse?: () => void
    onRefresh: () => Promise<unknown> | void
    isLoading: boolean
    renderHeader?: boolean
    /** @deprecated Prefer `toolbarExtras` so each control has its own keep rank. */
    headerActions?: React.ReactNode
    toolbarExtras?: SessionToolbarExtra[]
    api: ApiClient | null
    titleSuggestionAvailable?: boolean
    machineLabelsById?: Record<string, string>
    machinesById?: Record<string, Machine>
    machineListState?: MachineListState
    onRetryMachines?: () => Promise<unknown> | void
    selectedSessionId?: string | null
    searchDialog?: { shortcut: string | null; onClose: () => void; onCloseAutoFocus: () => void }
    keepSearchExpanded?: boolean
}) {
    const { t } = useTranslation()
    const {
        renderHeader = true,
        api,
        titleSuggestionAvailable = false,
        selectedSessionId,
        machineLabelsById = {},
        machinesById = {},
        onNewSessionInDirectory
    } = props
    const searchDialogOpen = props.searchDialog !== undefined
    // A row may move or disappear while the request or draft transfer is in flight.
    const selectedIdRef = useRef(selectedSessionId)
    useLayoutEffect(() => {
        selectedIdRef.current = selectedSessionId
        return () => { selectedIdRef.current = null }
    }, [selectedSessionId])
    const getSelectedSessionId = useCallback(() => selectedIdRef.current, [])
    const [deleteTarget, setDeleteTarget] = useState<SessionSummary | null>(null)
    const { features } = useFeatures(api)
    const githubPrAwarenessEnabled = Boolean(features?.githubPrAwareness.enabled)
    const hasJobs = useMemo(() => props.sessions.some(hasRunningAttachedJob), [props.sessions])
    const listClockTick = useMinuteTick(githubPrAwarenessEnabled || hasJobs)
    // Stable between minute ticks so memoized SessionItem rows do not
    // remount on unrelated SSE updates when awareness is off (or mid-minute).
    const prNowMs = useMemo(
        () => (githubPrAwarenessEnabled ? Date.now() : 0),
        [listClockTick, githubPrAwarenessEnabled]
    )
    const { sessionPreviewLimit } = useSessionPreviewLimit()
    const { sessionListStatusMode } = useSessionListStatusMode()
    const { view: sidebarView, setView: setListView } = useSessionListView()
    const listView = useMemo(
        () => searchDialogOpen ? { ...sidebarView, status: DEFAULT_SESSION_LIST_VIEW.status, unreadOnly: false } : sidebarView,
        [searchDialogOpen, sidebarView]
    )
    const listComparator = useMemo(() => createSessionComparator(listView), [listView])
    // Pinned and Blocked pull sessions out of the regular active/stopped flow
    // for an operator-attention reason — a session disconnecting there must
    // not reorder it ahead of one the operator engaged with more recently,
    // which `listComparator`'s stopped-recency grouping (upstream main #2518)
    // would otherwise do purely because disconnecting bumps `updatedAt`.
    const attentionSectionComparator = useMemo(
        () => createSessionComparator(listView, { groupStoppedByRecency: false }),
        [listView]
    )
    const lastSeenVersion = useSessionLastSeenVersion()
    const { quickUnpinPendingIds, quickArchivePendingIds, reopeningIds } = usePendingSessionQuickActions()

    // Date, scratchlist, active, and working are transient; unread uses the
    // upstream view store. showActiveOnly is deliberately independent of
    // the saved Show choice (listView.status) so it can be used for a
    // temporary scan (#2002).
    const [showScratchlistOnly, setShowScratchlistOnly] = useState(false)
    const [showActiveOnly, setShowActiveOnly] = useState(false)
    const [showWorkingOnly, setShowWorkingOnly] = useState(false)
    const {
        sessionIds: scratchlistSessionIds,
        isLoading: isScratchlistStatusLoading,
        error: scratchlistStatusError,
        refetch: refetchScratchlistSessionIds
    } = useScratchlistSessionIds(api, showScratchlistOnly)
    const isSessionUnread = useCallback(
        (session: SessionSummary) => isSessionUnreadInList(session),
        [lastSeenVersion] // eslint-disable-line react-hooks/exhaustive-deps
    )
    const { keepUnreadSessionsVisible } = useKeepUnreadSessionsVisible()
    // Unread rows may bypass the preview cap, never their parent folder.
    const previewIsUnread = keepUnreadSessionsVisible ? isSessionUnread : undefined
    // Blocked lens + travel state (#1717). Transient for the same reason.
    const [showBlockedOnly, setShowBlockedOnly] = useState(false)
    const [blockedSectionCollapsed, setBlockedSectionCollapsed] = useState(false)
    const [pendingBlockedScrollId, setPendingBlockedScrollId] = useState<string | null>(null)
    /** One row exempted from the saved status / machine / date filters so the
     *  jump can reach it without rewriting the operator's preferences. */
    const [revealBlockedSessionId, setRevealBlockedSessionId] = useState<string | null>(null)
    /** Set while a row's dismissal dialog is open, so the exemption above is
     *  not withdrawn mid-entry and take the dialog and its draft with it. */
    const [blockedDialogSessionId, setBlockedDialogSessionId] = useState<string | null>(null)
    // The dismissal dialog's target lives here, not on the row: a reply from
    // another client can move the row to a different section mid-typing, and
    // React would unmount the row — and the half-written reason with it.
    const [unblockTarget, setUnblockTarget] = useState<UnblockDialogTarget | null>(null)
    const requestUnblockDialog = useCallback((target: UnblockDialogTarget) => {
        setUnblockTarget(target)
        setBlockedDialogSessionId(target.sessionId)
    }, [])
    // Compared by identity so a LATE success from a dialog the operator has
    // already dismissed cannot close the one they opened next (#1717). The
    // first request's handler still holds this callback after its host
    // unmounted, and without the token it cleared the new target and
    // discarded a second half-written reason.
    const unblockTargetRef = useRef<UnblockDialogTarget | null>(null)
    unblockTargetRef.current = unblockTarget
    const closeUnblockDialog = useCallback((token?: UnblockDialogTarget) => {
        if (token !== undefined && unblockTargetRef.current !== token) return
        setUnblockTarget(null)
        setBlockedDialogSessionId(null)
    }, [])

    const holdBlockedDialog = useCallback(
        (sessionId: string | null) => setBlockedDialogSessionId(sessionId),
        []
    )
    const [flashBlockedSessionId, setFlashBlockedSessionId] = useState<string | null>(null)
    // Non-null for the window between the flash ending and focus actually
    // leaving the revealed row (#1717 cold-review round 27) — driven by its
    // OWN effect below, independent of `flashBlockedSessionId`'s lifecycle,
    // so tearing down THAT effect (triggered by the very transition that
    // starts this hold) does not also tear down the listener that is
    // supposed to outlive it.
    const [focusHoldSessionId, setFocusHoldSessionId] = useState<string | null>(null)
    // Read synchronously by the effect that releases the exemption on OTHER
    // triggers (dialog close, etc.) — state alone cannot do this because
    // `setFocusHoldSessionId` and `setFlashBlockedSessionId` land on the
    // SAME render, and that effect must see the hold already in place.
    const focusHeldAfterFlashRef = useRef(false)
    const [blockedOffscreen, setBlockedOffscreen] = useState<{ above: number; below: number }>(
        { above: 0, below: 0 }
    )
    const blockedJumpCursorRef = useRef(0)
    // Targets already visited in the current jump cycle (#1717 cold-review
    // round 21): a one-way arrow otherwise re-picks the same off-screen row
    // forever, so a blocker hidden behind a filter — never in `above`/`below`
    // — is never reached.
    const blockedJumpVisitedRef = useRef<Set<string>>(new Set())
    // Whether the jump currently in flight was activated by keyboard
    // (#1717 cold-review round 26) — read once the target row mounts, so
    // the scroll effect below knows whether to also move focus there. A
    // mouse click already leaves focus exactly where the operator put it
    // (the pill); only a keyboard activation needs the destination row to
    // become the new focus, or Tab continues from the pill through
    // intervening toolbar and list controls instead of landing on the
    // blocker just jumped to.
    const blockedJumpViaKeyboardRef = useRef(false)
    const { pinInProgressMode } = usePinInProgressSessions()
    // List sort/filter lives in SessionListView (#2263); jobs mode is #1404.
    const effectivePinInProgressMode: PinInProgressMode = pinInProgressMode
    const { blockedAlertMode } = useBlockedAlertMode()
    const { machineFilter: sidebarMachineFilter, setMachineFilter: setSidebarMachineFilter } = useSessionListMachineFilter()
    const [dialogMachineFilter, setDialogMachineFilter] = useState(sidebarMachineFilter)
    const machineFilter = searchDialogOpen ? dialogMachineFilter : sidebarMachineFilter
    const setMachineFilter = searchDialogOpen ? setDialogMachineFilter : setSidebarMachineFilter
    const showDetailedStatus = sessionListStatusMode === 'detailed'
    const latestSearch = useRef({ query: '' })
    // Every edit is a new object. React then skips an edit that the list has
    // already rendered, but not one that restores an earlier text.
    const [editedSearch, renderSearch] = useState(latestSearch.current)
    const setSearchQuery = useCallback((query: string) => {
        latestSearch.current = { query }
        // Not only once the list catches up, because Enter already acts on the new text.
        resetSearchResult()
        renderSearch(latestSearch.current)
    }, [])
    const [searchMode, setSearchMode] = useState<'metadata' | 'content'>('metadata')
    // A live update or a new search scope has to render the list anyway, so it
    // already uses the newest text, even if the transition of the last key press
    // isn't finished. Any other update keeps the text: if it turns out to change
    // nothing, React discards the render, and the effects of a new text never run.
    const search = useMemo(() => latestSearch.current, [editedSearch, props.sessions, searchMode])
    const searchQuery = search.query
    const applyTypedText = () => {
        if (latestSearch.current !== search) flushSync(() => renderSearch(latestSearch.current))
    }
    // A new query unfolds everything again, so the list has to catch up before a
    // fold. In the capture phase, so that the fold's own handler sees the new list.
    const applyTypedTextBeforeFold = (event: MouseEvent) => {
        const control = (event.target as Element).closest('button, [role="button"]')
        if (control?.hasAttribute('aria-expanded')) applyTypedText()
    }
    const [searchMatchMode, setSearchMatchMode] = useState<SessionSearchMode>('default')
    const [contentSearchResponse, setContentSearchResponse] = useState<SessionContentSearchResponse | null>(null)
    const [contentSearchLoading, setContentSearchLoading] = useState(false)
    const [contentSearchError, setContentSearchError] = useState(false)
    const [sidebarSearchExpanded, setSearchExpanded] = useState(false)
    const searchExpanded = searchDialogOpen || sidebarSearchExpanded
    const searchDialogRef = useRef<HTMLDivElement>(null)
    const [customStart, setCustomStart] = useState('')
    const [customEnd, setCustomEnd] = useState('')
    const [markAllReadOpen, setMarkAllReadOpen] = useState(false)
    const quickUnpinFocusRef = useRef<QuickUnpinFocusTarget | null>(null)
    // Actions-box width is the real icon budget (#2039). Measuring the full
    // row and subtracting a guessed search reserve left empty space after More.
    const headerRowRef = useRef<HTMLDivElement>(null)
    const headerActionsRef = useRef<HTMLDivElement>(null)
    const toolbarMeasureRef = useRef<HTMLDivElement>(null)
    const actionsObserverRef = useRef<ResizeObserver | null>(null)
    const [headerRowWidth, setHeaderRowWidth] = useState(0)
    const [toolbarSlotWidths, setToolbarSlotWidths] = useState<Record<string, number>>({})
    const [toolbarChrome, setToolbarChrome] = useState({ morePx: TOOLBAR_MORE_PX, gapPx: TOOLBAR_GAP_PX, blockedPx: 0 })
    const blockedControlsRef = useRef<HTMLDivElement>(null)
    const [searchChromePx, setSearchChromePx] = useState(0)
    const [searchMaxPx, setSearchMaxPx] = useState(0)
    // jsdom reports clientWidth 0; the row observer publishes the stubbed width.
    const [toolbarRowBoxPx, setToolbarRowBoxPx] = useState(0)

    const searchChromeDirtyRef = useRef(true)
    const prevSearchExpandedRef = useRef(searchExpanded)
    const prevHasQueryRef = useRef(searchQuery.length > 0)
    const [, bumpSearchChromeTick] = useState(0)
    const searchNodeRef = useRef<HTMLElement | null>(null)
    const searchMutationObserverRef = useRef<MutationObserver | null>(null)
    const observedChromePartsRef = useRef<Set<HTMLElement>>(new Set())
    const searchElementSizesRef = useRef<WeakMap<Element, { width: number; height: number }>>(new WeakMap())

    const syncSearchChromeObservers = useCallback((search: HTMLElement | null) => {
        if (typeof ResizeObserver === 'undefined') {
            searchMutationObserverRef.current?.disconnect()
            searchMutationObserverRef.current = null
            return
        }
        const ro = actionsObserverRef.current
        const prevSearch = searchNodeRef.current
        if (prevSearch && prevSearch !== search) {
            if (ro) {
                ro.unobserve(prevSearch)
                for (const el of observedChromePartsRef.current) ro.unobserve(el)
            }
            observedChromePartsRef.current.clear()
            searchMutationObserverRef.current?.disconnect()
            searchMutationObserverRef.current = null
        }
        searchNodeRef.current = search
        if (!search) {
            return
        }
        if (ro) {
            ro.observe(search)
            const currentParts = new Set(search.querySelectorAll<HTMLElement>('[data-toolbar-chrome]'))
            for (const el of observedChromePartsRef.current) {
                if (!currentParts.has(el)) {
                    ro.unobserve(el)
                    observedChromePartsRef.current.delete(el)
                }
            }
            for (const el of currentParts) {
                if (!observedChromePartsRef.current.has(el)) {
                    ro.observe(el)
                    observedChromePartsRef.current.add(el)
                }
            }
        }
        if (typeof MutationObserver !== 'undefined' && !searchMutationObserverRef.current) {
            const mo = new MutationObserver(() => {
                if (search.dataset.expanded === 'true') {
                    return
                }
                const currentParts = new Set(search.querySelectorAll<HTMLElement>('[data-toolbar-chrome]'))
                const partsChanged = currentParts.size !== observedChromePartsRef.current.size
                    || [...currentParts].some((el) => !observedChromePartsRef.current.has(el))
                if (!partsChanged) return
                syncSearchChromeObservers(search)
                searchChromeDirtyRef.current = true
                bumpSearchChromeTick((v) => v + 1)
            })
            mo.observe(search, { childList: true, subtree: true })
            searchMutationObserverRef.current = mo
        }
    }, [])

    const setSearchNode = useCallback((node: HTMLDivElement | null) => {
        syncSearchChromeObservers(node)
        searchChromeDirtyRef.current = true
    }, [syncSearchChromeObservers])

    // Search expand unmounts the actions box. A callback ref re-observes the
    // new node when search collapses; an effect keyed only on showHeaderRow does not.
    const setHeaderActionsNode = useCallback((node: HTMLDivElement | null) => {
        headerActionsRef.current = node
        actionsObserverRef.current?.disconnect()
        actionsObserverRef.current = null
        observedChromePartsRef.current.clear()
        // Search expand unmounts this node — keep the last positive width so
        // we do not fall back to a permissive unmeasured budget mid-cycle.
        if (!node || typeof ResizeObserver === 'undefined') return
        const publishActions = (reported = 0) => {
            // flex-1 allocation, not the icon cluster's intrinsic width and not
            // the previous expanded-search layout (#2040).
            const allocated = node.clientWidth
            const width = allocated > 0 ? allocated : reported
            if (width > 0) setHeaderRowWidth(width)
        }
        const ro = new ResizeObserver((entries) => {
            let actionsWidth = 0
            let sawActions = false
            let sawSearch = false
            for (const entry of entries) {
                const target = entry.target
                const reported = entry.contentRect.width ?? 0
                const client = target instanceof HTMLElement ? target.clientWidth : 0
                const width = client > 0 ? client : reported
                if (target === headerRowRef.current && target !== node && width > 0) {
                    setToolbarRowBoxPx((previous) => previous === width ? previous : width)
                }
                if (target === node) {
                    sawActions = true
                    actionsWidth = width
                }
                if (target instanceof HTMLElement && (target.dataset.testid === 'session-list-search' || target.hasAttribute('data-toolbar-chrome'))) {
                    const isExpanded = target.dataset.expanded === 'true'
                        || target.closest('[data-testid="session-list-search"]')?.getAttribute('data-expanded') === 'true'
                    if (isExpanded) continue
                    const prev = searchElementSizesRef.current.get(target)
                    const reportedW = entry.contentRect.width ?? 0
                    const targetW = target.offsetWidth || target.clientWidth || (Number.parseFloat(target.style.minWidth) || reportedW)
                    if (!prev || Math.abs(prev.width - targetW) >= 0.5) {
                        sawSearch = true
                        searchElementSizesRef.current.set(target, { width: targetW, height: 0 })
                    }
                }
            }
            if (sawActions) publishActions(actionsWidth)
            if (sawSearch) {
                searchChromeDirtyRef.current = true
                bumpSearchChromeTick((v) => v + 1)
            }
        })
        ro.observe(node)
        const row = headerRowRef.current
        if (row && row !== node) ro.observe(row)
        actionsObserverRef.current = ro
        const search = searchNodeRef.current ?? headerRowRef.current?.querySelector<HTMLElement>('[data-testid="session-list-search"]') ?? null
        syncSearchChromeObservers(search)
        publishActions(node.clientWidth || node.getBoundingClientRect().width)
    }, [syncSearchChromeObservers])
    const normalizedQuery = normalizeSearch(searchQuery)
    const timeRange = getSessionTimeRange(customStart, customEnd)
    const isSearchFiltering = normalizedQuery.length > 0 || timeRange !== null
    const ephemeralFilter = isSearchFiltering || showScratchlistOnly || showActiveOnly || showWorkingOnly || showBlockedOnly
    const isFiltering = ephemeralFilter || listView.unreadOnly

    const contentSearchActive = searchMode === 'content' && normalizedQuery.length > 0
    const contentSearchReady = contentSearchActive
        && Array.from(normalizedQuery).length >= MIN_CONTENT_SEARCH_QUERY_LENGTH
    const contentSearchHasIncompleteResults = contentSearchActive
        && contentSearchReady
        && !contentSearchLoading
        && !contentSearchError
        && contentSearchResponse?.hasPotentiallyIncompleteResults === true

    const resolveMachineLabel = (machineId: string | null): string => {
        if (machineId && machineLabelsById[machineId]) {
            return machineLabelsById[machineId]
        }
        if (machineId) {
            return machineId.slice(0, 8)
        }
        return t('machine.unknown')
    }

    // Split so the blocked count can be taken BEFORE status/unread narrowing:
    // a blocked agent whose CLI disconnected is exactly the one worth
    // surfacing, and it is not "active" — `sidebarSessions` stays the
    // pre-narrowed base those fleet-wide counts read from.
    const sidebarSessions = useMemo(
        () => prepareSidebarSessions(props.sessions, selectedSessionId),
        [props.sessions, selectedSessionId]
    )
    const machineListState = listView.onlineMachinesOnly ? props.machineListState ?? 'ready' : 'ready'
    const onlineMachines = listView.onlineMachinesOnly ? props.machinesById : undefined
    const filterByOnlineMachine = useCallback((sessions: SessionSummary[]) => {
        if (!listView.onlineMachinesOnly) return sessions
        return sessions.filter(session => {
            const machineId = session.metadata?.machineId
            return machineId && onlineMachines?.[machineId]?.active
        })
    }, [listView.onlineMachinesOnly, onlineMachines])
    const machineScopedSessions = useMemo(
        () => listView.onlineMachinesOnly
            ? prepareSidebarSessions(filterByOnlineMachine(props.sessions), selectedSessionId)
            : sidebarSessions,
        [listView.onlineMachinesOnly, props.sessions, selectedSessionId, sidebarSessions, filterByOnlineMachine]
    )
    const readableSessions = useMemo(
        () => props.sessions.filter(session => shouldShowSessionInSidebar(session, selectedSessionId)),
        [props.sessions, selectedSessionId]
    )
    // Keep status filtering separate from the unread lens. Machine choices are
    // derived from this set, so selecting a machine with no unread matches must
    // stay an empty intersection instead of falling back to another machine.
    // The jump target is exempted exactly where the selected session already
    // is, so revealing one row needs no change to saved preferences.
    const filterExemptId = revealBlockedSessionId ?? selectedSessionId
    // Release a held exemption once nothing is using it — in practice, after an
    // unblock dialog opened on the revealed row is closed.
    //
    // `flashBlockedSessionId === null` cannot carry that decision on its own:
    // it reads the same before the flash starts as after it ends. This effect
    // ran on the render right after the pill set the exemption and revoked it
    // immediately, so the jump target was filtered back out before the scroll
    // effect below could ever find it — the jump did nothing at all.
    // `pendingBlockedScrollId` is what distinguishes the two: it is non-null
    // for exactly the in-flight window between the two.
    useEffect(() => {
        if (blockedDialogSessionId !== null) return
        if (revealBlockedSessionId === null) return
        if (pendingBlockedScrollId !== null) return
        if (flashBlockedSessionId !== null) return
        // A keyboard-focused control can still be inside the row the flash
        // just stopped highlighting (#1717 cold-review round 27) — the
        // focus-hold effect below owns releasing the exemption once focus
        // actually leaves it; releasing here too would unmount the row
        // regardless of where focus still is.
        if (focusHeldAfterFlashRef.current) return
        setRevealBlockedSessionId(null)
    }, [blockedDialogSessionId, revealBlockedSessionId, flashBlockedSessionId, pendingBlockedScrollId])
    const allSessions = useMemo(
        () => filterSessionsForListStatus(machineScopedSessions, listView.status, filterExemptId),
        [machineScopedSessions, filterExemptId, listView.status]
    )
    const unreadSessionCount = useMemo(
        () => getUnreadSessionCount(readableSessions),
        [lastSeenVersion, readableSessions]
    )
    const sessionActivityDates = useMemo(
        () => new Set(allSessions.map(session => formatDateValue(new Date(session.updatedAt)))),
        [allSessions]
    )
    const hasTextQuery = normalizedQuery.length > 0 && !contentSearchActive
    const timeScopedSessions = useMemo(
        () => timeRange === null
            ? allSessions
            : allSessions.filter(session => sessionMatchesTimeRange(session, timeRange, filterExemptId)),
        [allSessions, filterExemptId, timeRange?.start, timeRange?.end] // eslint-disable-line react-hooks/exhaustive-deps
    )
    const searchScoreIndex = useMemo(
        () => searchMatchMode === 'default' && hasTextQuery
            ? buildSessionSearchScoreIndex(timeScopedSessions, normalizedQuery, resolveMachineLabel)
            : null,
        [hasTextQuery, searchMatchMode, timeScopedSessions, normalizedQuery, machineLabelsById] // eslint-disable-line react-hooks/exhaustive-deps
    )
    // A content-search result's own `session` snapshot is only as fresh as
    // the request that returned it. Dismissing a blocker while the query
    // stays open and the candidate id set is unchanged no longer forces a
    // refetch (#1717 cold-review round 37) — the stable-ids fix above means
    // a search hit's snippet/nav target now outlives a live field like
    // dismissal, so render each hit against the current session by id
    // rather than the frozen one the search response carried.
    const sessionsById = useMemo(
        () => new Map(props.sessions.map(session => [session.id, session])),
        [props.sessions]
    )
    const visibleSessions = useMemo(
        () => {
            if (contentSearchActive) {
                const results = (contentSearchResponse?.results ?? []).map(
                    (result) => sessionsById.get(result.session.id) ?? result.session
                )
                const prepared = prepareSidebarSessions(filterByOnlineMachine(results), filterExemptId)
                const byStatus = filterSessionsForListStatus(prepared, listView.status, filterExemptId)
                const unreadFiltered = listView.unreadOnly
                    ? filterUnreadSessionsOnly(byStatus, isSessionUnread, filterExemptId)
                    : byStatus
                return unreadFiltered.filter(session => sessionMatchesTimeRange(session, timeRange, filterExemptId))
            }
            if (!isFiltering) return allSessions
            const matched = searchMatchMode === 'exclude'
                ? timeScopedSessions.filter(session => sessionMatchesSearchMode(
                    session,
                    normalizedQuery,
                    resolveMachineLabel(session.metadata?.machineId ?? null),
                    'exclude'
                ))
                : searchScoreIndex
                    ? timeScopedSessions.filter(session => searchScoreIndex.matchedIds.has(session.id))
                    : timeScopedSessions.filter(session => sessionMatchesQuery(
                        session,
                        normalizedQuery,
                        resolveMachineLabel(session.metadata?.machineId ?? null)
                    ))
            if (hasTextQuery && searchScoreIndex) {
                return sortSessionsBySearchRelevance(matched, searchScoreIndex)
            }
            return matched
        },
        [allSessions, contentSearchActive, contentSearchResponse, sessionsById, filterByOnlineMachine, hasTextQuery, isFiltering, normalizedQuery, searchMatchMode, searchScoreIndex, filterExemptId, listView.status, listView.unreadOnly, isSessionUnread, machineLabelsById, timeScopedSessions, timeRange?.start, timeRange?.end] // eslint-disable-line react-hooks/exhaustive-deps
    )
    const contentSnippetBySessionId = useMemo(() => {
        const snippets = new Map<string, string>()
        for (const result of contentSearchResponse?.results ?? []) {
            snippets.set(result.session.id, result.match.snippet)
        }
        return snippets
    }, [contentSearchResponse])
    const contentTargetMessageIdBySessionId = useMemo(() => {
        const messageIds = new Map<string, string>()
        for (const result of contentSearchResponse?.results ?? []) {
            messageIds.set(result.session.id, result.match.messageId)
        }
        return messageIds
    }, [contentSearchResponse])
    const contentSearchTruncatedBySessionId = useMemo(() => {
        const truncated = new Set<string>()
        for (const result of contentSearchResponse?.results ?? []) {
            if (result.match.truncated) truncated.add(result.session.id)
        }
        return truncated
    }, [contentSearchResponse])
    const allGroups = useMemo(
        () => groupSessionsByDirectory(allSessions),
        [allSessions]
    )
    const machineFilters = useMemo(
        () => groupByMachine(allGroups, resolveMachineLabel),
        [allGroups, machineLabelsById] // eslint-disable-line react-hooks/exhaustive-deps
    )
    const machineFilterItems = useMemo(
        () => machineFilters.map((mg) => {
            const machine = mg.machineId ? machinesById[mg.machineId] : undefined
            return {
                id: mg.machineId ?? UNKNOWN_MACHINE_ID,
                label: mg.label,
                sessionCount: mg.totalSessions,
                healthPresentation: presentMachineHealth(
                    machine?.health,
                    getMachinePlatform(machine)
                )
            }
        }),
        [machineFilters, machinesById]
    )
    const showMachineFilterBar = machineFilters.length >= 2
    // With a single machine there is nothing to filter, but health and the
    // session count still belong in the sidebar: render a compact summary
    // row instead of the filter bar. The row is derived from session groups,
    // but those disappear when the sole machine has no visible sessions
    // (fresh install, or "active only" filtering); fall back to the machines
    // list so its health stays visible (#1259).
    const soleRegisteredMachine = machineFilters.length === 0 && Object.keys(machinesById).length === 1
        ? Object.values(machinesById)[0]
        : null
    const singleMachineItem = machineFilters.length === 1
        ? machineFilterItems[0]
        : soleRegisteredMachine && (!listView.onlineMachinesOnly || soleRegisteredMachine.active)
            ? {
                id: soleRegisteredMachine.id,
                label: resolveMachineLabel(soleRegisteredMachine.id),
                sessionCount: 0,
                healthPresentation: presentMachineHealth(
                    soleRegisteredMachine.health,
                    getMachinePlatform(soleRegisteredMachine)
                )
            }
            : null
    // A persisted filter whose machine no longer has sessions falls back to
    // "All"; with at most one machine the bar is hidden and never filters.
    const activeMachineFilter = showMachineFilterBar && machineFilter !== null
        && machineFilters.some(mg => (mg.machineId ?? UNKNOWN_MACHINE_ID) === machineFilter)
        ? machineFilter
        : null

    const contentSearchCandidateSessions = useMemo(() => {
        let filtered = allSessions.filter(session => sessionMatchesTimeRange(session, timeRange, filterExemptId))
        if (listView.unreadOnly) {
            filtered = filterUnreadSessionsOnly(
                filtered,
                isSessionUnread,
                filterExemptId
            )
        }
        if (showActiveOnly) {
            filtered = filterActiveSessionsOnly(filtered, filterExemptId)
        }
        if (showWorkingOnly) {
            filtered = filterWorkingSessionsOnly(filtered, filterExemptId)
        }
        if (showScratchlistOnly) {
            if (isScratchlistStatusLoading || scratchlistStatusError) return []
            filtered = filterScratchlistSessionsOnly(filtered, filterExemptId, scratchlistSessionIds)
        }
        // The blocked lens has to narrow the candidate ids too, not just the
        // rendered rows. `searchMessageContent` keeps only the 100 most
        // recently updated matching sessions, so submitting unblocked
        // candidates lets them consume the budget and drop an older blocked
        // match the lens is specifically asking for.
        if (showBlockedOnly) {
            const now = Date.now()
            filtered = filtered.filter(session =>
                session.id === filterExemptId || sessionIsBlocked(session, { now })
            )
        }
        return activeMachineFilter === null
            ? filtered
            : filtered.filter(session =>
                (session.metadata?.machineId ?? UNKNOWN_MACHINE_ID) === activeMachineFilter
            )
    }, [
        allSessions,
        activeMachineFilter,
        isScratchlistStatusLoading,
        lastSeenVersion,
        scratchlistSessionIds,
        scratchlistStatusError,
        filterExemptId,
        showScratchlistOnly,
        showActiveOnly,
        showWorkingOnly,
        showBlockedOnly,
        listView.unreadOnly,
        timeRange?.start,
        timeRange?.end
    ])

    // Not a plain `useMemo`: `contentSearchCandidateSessions` is a NEW array
    // (with new session object references for any patched session) on
    // every SSE patch, including a revision-only keepalive that changes
    // nothing visible — `isRenderIrrelevantPatch` treats a bare
    // `thinkingRevision` bump as render-relevant on purpose (#1717 cold-
    // review rounds 22/28/30), so this recomputes on every such tick too.
    // A `useMemo` keyed on that array's REFERENCE would then return a new
    // ids array every tick even when the ACTUAL ids are identical, and the
    // search effect below — keyed on this array by reference — would
    // abort and restart the same search on every keepalive while it was
    // open (#1717 cold-review round 36). Comparing against the previous
    // VALUE and reusing that array when nothing actually changed is what
    // keeps the effect's own dependency stable across a revision-only tick.
    const contentSearchSessionIdsRef = useRef<string[]>([])
    const contentSearchSessionIds = useMemo(() => {
        const next = contentSearchCandidateSessions.map(session => session.id)
        const previous = contentSearchSessionIdsRef.current
        const unchanged = next.length === previous.length
            && next.every((id, index) => id === previous[index])
        if (unchanged) return previous
        contentSearchSessionIdsRef.current = next
        return next
    }, [contentSearchCandidateSessions])

    // The id-stability fix above deliberately drops a refetch when
    // membership is unchanged, but a NEW matching message inside an
    // existing candidate's transcript doesn't change membership either.
    // `contentRevision` only advances for eligible AGENT output — by
    // design, for the unread badge this field actually exists for — so a
    // new OPERATOR prompt, also indexed by content search, needs a
    // separate signal: `lastUserMessageAt` is the hub's own monotonic
    // watermark for exactly that, already carried on every SessionSummary
    // (#1717 cold-review round 37). A rewind that deletes an indexed
    // message has no equivalent signal on the summary today and is
    // tracked separately (tiann/hapi#2708) rather than folded in here. A
    // plain string of these two per candidate compares by VALUE in the
    // effect's dependency array below, so it only forces a refetch when
    // one of them actually changed.
    const contentSearchRevisionSignature = contentSearchCandidateSessions
        .map(session => `${session.id}:${session.contentRevision ?? 0}:${session.lastUserMessageAt ?? 0}`)
        .join(',')

    useEffect(() => {
        if (!contentSearchReady || !api) {
            setContentSearchResponse(null)
            setContentSearchLoading(false)
            setContentSearchError(false)
            return
        }

        // Do not leave the previous query's targets clickable while the new
        // request is waiting for its debounce window.
        setContentSearchResponse(null)
        setContentSearchError(false)
        if (contentSearchSessionIds.length === 0) {
            setContentSearchResponse({ results: [], hasPotentiallyIncompleteResults: false })
            setContentSearchLoading(false)
            return
        }

        const controller = new AbortController()
        setContentSearchLoading(true)
        const timer = window.setTimeout(() => {
            const limit = Math.min(100, Math.max(50, contentSearchSessionIds.length))
            void api.searchSessionContent(
                normalizedQuery,
                limit,
                controller.signal,
                contentSearchSessionIds
            )
                .then((response) => {
                    if (controller.signal.aborted) return
                    setContentSearchResponse(response)
                })
                .catch(() => {
                    if (controller.signal.aborted) return
                    setContentSearchResponse({ results: [], hasPotentiallyIncompleteResults: false })
                    setContentSearchError(true)
                })
                .finally(() => {
                    if (!controller.signal.aborted) setContentSearchLoading(false)
                })
        }, 180)

        return () => {
            window.clearTimeout(timer)
            controller.abort()
        }
    }, [api, contentSearchReady, contentSearchSessionIds, contentSearchRevisionSignature, normalizedQuery])


    // Apply the session lens after search/time and before machine scope — so
    // machineFilters (from allSessions) stay stable. Filtering into allSessions
    // would drop machines with zero matching sessions and clear a persisted
    // machine selection.
    const sessionFilteredSessions = useMemo(() => {
        let filtered = listView.unreadOnly
            ? filterUnreadSessionsOnly(visibleSessions, isSessionUnread, filterExemptId)
            : visibleSessions
        // Active and Working are AND-composed with the other lenses (#2002).
        // These temporary filters leave the saved Show choice intact.
        if (showActiveOnly) {
            filtered = filterActiveSessionsOnly(filtered, filterExemptId)
        }
        if (showWorkingOnly) {
            filtered = filterWorkingSessionsOnly(filtered, filterExemptId)
        }
        if (showScratchlistOnly) {
            if (isScratchlistStatusLoading || scratchlistStatusError) {
                return []
            }
            filtered = filterScratchlistSessionsOnly(
                filtered,
                filterExemptId,
                scratchlistSessionIds
            )
        }
        // Blocked lens. Sits alongside the native unread-only view filter
        // rather than inside it: "you have not looked at this" and "it stopped
        // and needs you" are different questions, and a blocked session you
        // already read is still blocked.
        if (showBlockedOnly) {
            const now = Date.now()
            filtered = filtered.filter(session =>
                session.id === filterExemptId || sessionIsBlocked(session, { now })
            )
        }
        // `filterExemptId` is `revealBlockedSessionId ?? selectedSessionId`
        // — see `restoreSelectedSessionExemption`'s own doc comment for why
        // the two are not interchangeable. Restoring from `machineScopedSessions`,
        // not `visibleSessions`: the saved "Active sessions only" status
        // filter (`listView.status`) already ran against the CURRENT
        // `filterExemptId` upstream of `visibleSessions`, so a jump that
        // just replaced the selected session's exemption can have already
        // erased it from `visibleSessions` too, with nothing left there to
        // restore (#1717 cold-review round 29).
        if (listView.onlineMachinesOnly && revealBlockedSessionId && !filtered.some(session => session.id === revealBlockedSessionId)) {
            const target = sidebarSessions.find(session => session.id === revealBlockedSessionId)
            if (target) filtered = [...filtered, target]
        }
        return restoreSelectedSessionExemption(filtered, machineScopedSessions, selectedSessionId, filterExemptId)
    }, [
        showBlockedOnly,
        isScratchlistStatusLoading,
        lastSeenVersion,
        scratchlistSessionIds,
        scratchlistStatusError,
        filterExemptId,
        selectedSessionId,
        showScratchlistOnly,
        showActiveOnly,
        showWorkingOnly,
        listView.unreadOnly,
        visibleSessions,
        listView.onlineMachinesOnly,
        revealBlockedSessionId,
        machineScopedSessions,
        sidebarSessions
    ])
    const machineFilteredSessions = useMemo(
        () => activeMachineFilter === null
            ? sessionFilteredSessions
            : sessionFilteredSessions.filter(session =>
                // `revealBlockedSessionId`, NOT `filterExemptId`. The latter
                // falls back to the selected session, which widened the base
                // machine filter: with a machine-A session open, switching the
                // list to machine B left A's row on screen with no jump
                // involved. Only an in-flight jump may cross machines, and
                // only for as long as it holds its exemption.
                session.id === revealBlockedSessionId
                || (session.metadata?.machineId ?? UNKNOWN_MACHINE_ID) === activeMachineFilter
            ),
        [sessionFilteredSessions, activeMachineFilter, revealBlockedSessionId]
    )
    // Members of a session group render under their leader, so every section
    // below works with leaders and ungrouped sessions only.
    const sessionGroupLayout = useMemo(
        () => layoutSessionGroups(allSessions, machineFilteredSessions),
        [allSessions, machineFilteredSessions]
    )
    const topLevelSessions = sessionGroupLayout.topLevel
    // Whole groups, for actions that reach members the list is not showing.
    const allGroupMembersByLeader = useMemo(() => collectGroupMembers(props.sessions), [props.sessions])
    // Members the current filters show, nested here or pinned elsewhere.
    const shownGroupMembersByLeader = useMemo(() => collectGroupMembers(machineFilteredSessions), [machineFilteredSessions])
    const groupMembersByLeader = sessionGroupLayout.membersByLeader
    // Folders track the selected row; for a selected member that is its leader.
    const folderSelectedId = (selectedSessionId ? sessionGroupLayout.leaderIdByMember.get(selectedSessionId) : undefined)
        ?? selectedSessionId
    const rowPreviewIsUnread = useMemo(
        () => previewIsUnread
            ? (session: SessionSummary) => previewIsUnread(session)
                || (groupMembersByLeader.get(session.id)?.some(previewIsUnread) ?? false)
            : undefined,
        [previewIsUnread, groupMembersByLeader]
    )
    // A member waiting on the operator keeps its leader's row in the preview,
    // as the member's own row did before it was nested.
    const rowHasWaitingMember = useCallback(
        (session: SessionSummary) => groupMembersByLeader.get(session.id)
            ?.some(member => member.active && member.pendingRequestsCount > 0) ?? false,
        [groupMembersByLeader]
    )
    // Search ranks a leader, and through it its folder, by its best member.
    const rowSearchScoreIndex = useMemo(() => {
        if (!searchScoreIndex || groupMembersByLeader.size === 0) return searchScoreIndex
        const scores = new Map(searchScoreIndex.scores)
        for (const [leaderId, members] of groupMembersByLeader) {
            const best = Math.max(scores.get(leaderId) ?? 0, ...members.map(member => scores.get(member.id) ?? 0))
            if (best > 0) scores.set(leaderId, best)
        }
        return { ...searchScoreIndex, scores }
    }, [searchScoreIndex, groupMembersByLeader])
    const globalPinnedSessions = useMemo(() => {
        const pinned = topLevelSessions.filter((session) => Boolean(session.globalPinned))
        if (rowSearchScoreIndex && hasTextQuery) {
            return sortSessionsBySearchRelevance(pinned, rowSearchScoreIndex)
        }
        return [...pinned].sort(attentionSectionComparator)
    }, [topLevelSessions, rowSearchScoreIndex, hasTextQuery, attentionSectionComparator])
    // Fleet-wide count, deliberately computed BEFORE search / time / unread /
    // machine narrowing: the pill exists to tell the operator how much blocked
    // work exists, and a count that silently shrank behind a filter would be
    // worse than no count at all. `jumpToNextBlocked` drops those filters when
    // it has to reach one of these rows.
    const blockedSessions = useMemo(() => {
        const now = Date.now()
        return sidebarSessions
            .filter(session => sessionIsBlocked(session, { now }))
            .sort((a, b) => b.updatedAt - a.updatedAt)
    }, [sidebarSessions])
    const blockedCount = blockedSessions.length
    const blockedAlerting = useBlockedArrivalAlert(
        useMemo(() => blockedSessions.map(session => session.id), [blockedSessions]),
        searchDialogOpen ? 'count' : blockedAlertMode,
        !searchDialogOpen && props.sessions.length > 0
    )

    // Rows for the pinned Blocked section. Globally pinned rows keep their own
    // section (the operator put them there on purpose) and still carry the
    // rail + chip where they sit.
    const blockedSectionSessions = useMemo(() => {
        const now = Date.now()
        const blocked = machineFilteredSessions
            .filter(session => !session.globalPinned && sessionIsBlocked(session, { now }))
        // Same ordering rule as the global-pinned section. A bare `updatedAt`
        // sort discarded the search ranking the matches had already been
        // given, so a recently touched path-only match outranked an older
        // exact title match — and outside search it silently overrode the
        // operator's configured list order too.
        if (searchScoreIndex && hasTextQuery) {
            return sortSessionsBySearchRelevance(blocked, searchScoreIndex)
        }
        return [...blocked].sort(attentionSectionComparator)
    }, [machineFilteredSessions, searchScoreIndex, hasTextQuery, attentionSectionComparator])
    // Globally pinned blockers stay in Pinned rather than moving to Blocked,
    // so their collapsed rows are attributed to THAT header (#1717).
    const pinnedBlockedIds = useMemo(() => {
        const now = Date.now()
        return globalPinnedSessions
            .filter((session) => sessionIsBlocked(session, { now }))
            .map((session) => session.id)
    }, [globalPinnedSessions])
    const blockedSectionIds = useMemo(
        () => new Set(blockedSectionSessions.map(session => session.id)),
        [blockedSectionSessions]
    )

    const runningSessions = useMemo(() => {
        const byRelevanceOrRecent = (a: SessionSummary, b: SessionSummary) => {
            if (rowSearchScoreIndex && hasTextQuery) {
                return compareSessionsBySearchRelevance(a, b, rowSearchScoreIndex)
            }
            return listComparator(a, b)
        }
        // Floated into the Blocked section instead. Without this a blocked
        // but still-connected agent renders twice — and worse, the quiet
        // grey "Active" bucket is exactly where it used to hide. A blocked
        // leader is excluded here the same way; a blocked group MEMBER never
        // needs the same treatment, since `bucketRunningGroups` only ever
        // pushes the leader into a bucket, never a member directly.
        const candidates = topLevelSessions.filter(session => !blockedSectionIds.has(session.id))
        return bucketRunningGroups(candidates, groupMembersByLeader, effectivePinInProgressMode, byRelevanceOrRecent, api?.hubClock?.now())
    }, [api, listClockTick, topLevelSessions, groupMembersByLeader, blockedSectionIds, effectivePinInProgressMode, rowSearchScoreIndex, hasTextQuery, listComparator])
    // Stopped rows show their stop time only where the list orders them by it:
    // Active first, and no text query (which orders rows by relevance or, for
    // project rows in either search mode, by the legacy comparator).
    const stoppedTimeShown = listView.activeFirst && !hasTextQuery
    const runningSessionTotal = runningSessions.jobs.length
        + runningSessions.working.length
        + runningSessions.pending.length
    const groups = useMemo(
        () => {
            const inProgressIds = new Set(Object.values(runningSessions).flat().map(session => session.id))
            const grouped = groupSessionsByDirectory(
                // `inProgressIds` already reflects every exclusion
                // `bucketRunningGroups` itself applies (pinned,
                // globalPinned, `effectivePinInProgressMode`) — re-deriving
                // those here would duplicate that logic and risk drifting
                // from it. Blocked sessions are excluded separately: they
                // never enter `runningSessions` at all (floated to the
                // Blocked section instead), so they are never in
                // `inProgressIds` either, and would otherwise fall through
                // into this catch-all group and render twice.
                topLevelSessions.filter(session => (
                    !session.globalPinned
                    && !inProgressIds.has(session.id)
                    && !blockedSectionIds.has(session.id)
                )),
                // Search keeps its own contract: relevance first, then the stable
                // last-message order for ties, whatever the list view says.
                hasTextQuery ? undefined : listView
            )
            if (rowSearchScoreIndex && hasTextQuery) {
                return rankSessionGroupsBySearchRelevance(grouped, rowSearchScoreIndex)
            }
            return grouped
        },
        [runningSessions, topLevelSessions, blockedSectionIds, rowSearchScoreIndex, hasTextQuery, listView]
    )
    // Directory groups whose rows all floated to the pinned sections still
    // render an action-only header so copy-path / new-session-in-directory
    // stay available (no rows to group, but the project itself is live).

    // Based on the same machineFilteredSessions set as `groups` so the machine
    // filter stays consistent.

    const allDirectoryGroups = useMemo(
        () => groupSessionsByDirectory(
            topLevelSessions.filter((session) => !session.globalPinned),
            listView
        ),
        [topLevelSessions, listView]
    )
    // Unfiltered project membership for group-wide actions (archive all).
    const projectSessionsByKey = useMemo(
        () => new Map(groupSessionsByDirectory(props.sessions).map((group) => [group.key, group.sessions])),
        [props.sessions]
    )
    const actionOnlyGroups = useMemo(() => {
        // Under the blocked lens the operator asked for blocked rows and
        // nothing else; every directory would otherwise contribute a bare
        // action-only header, which is exactly the noise the lens removes.
        if (showBlockedOnly) {
            return []
        }
        // Otherwise also needed when the Blocked section (not the in-progress
        // pin) is what emptied a directory, or the project's copy-path /
        // new-session actions would vanish with its last row.
        if (effectivePinInProgressMode === 'off' && blockedSectionIds.size === 0) {
            return []
        }
        const visibleKeys = new Set(groups.map((group) => group.key))
        return allDirectoryGroups.filter((group) => !visibleKeys.has(group.key))
    }, [groups, allDirectoryGroups, effectivePinInProgressMode, blockedSectionIds, showBlockedOnly])
    // Disambiguate colliding project basenames on the same machine (`work/hapi`
    // vs `oss/hapi`) while keeping unique basenames compact (`hapi`).
    const projectGroupTitles = useMemo(
        () => disambiguateProjectGroupTitles([...groups, ...actionOnlyGroups]),
        [groups, actionOnlyGroups]
    )
    // Save explicit folds only, never temporary search expansion or inferred liveness.
    const identity = api?.getReadStateScope?.()
    const foldKey = identity ? `hapi.closed-projects.v1:${identity}` : null
    const [foldRevision, setFoldRevision] = useState(0)
    const savedFolds = useMemo(() => readClosedProjects(foldKey), [foldKey, foldRevision])
    // Member lists start folded; only explicit opens are saved.
    const memberListKey = identity ? `hapi.open-session-groups.v1:${identity}` : null
    const savedOpenMemberLists = useMemo(() => readClosedProjects(memberListKey), [memberListKey, foldRevision])
    const [memberListOverrides, setMemberListOverrides] = useState<Map<string, boolean>>(
        () => new Map()
    )
    // Leader rows are memoized; hand them one stable toggle that reads the
    // current fold state through a ref.
    const toggleMemberListRef = useRef<(leaderId: string, isOpen: boolean) => void>(() => {})
    const onToggleGroup = useCallback(
        (leaderId: string, isOpen: boolean) => toggleMemberListRef.current(leaderId, isOpen),
        []
    )
    // Folds made while filtering last only as long as the filter.
    const [filterMemberListOverrides, setFilterMemberListOverrides] = useState<Map<string, boolean>>(
        () => new Map()
    )
    useEffect(() => {
        if (isFiltering) return
        setFilterMemberListOverrides(prev => prev.size === 0 ? prev : new Map())
    }, [isFiltering])
    const [collapseOverrides, setCollapseOverrides] = useState<Map<string, boolean>>(
        () => new Map()
    )
    const [filterCollapseOverrides, setFilterCollapseOverrides] = useState<Map<string, boolean>>(
        () => new Map()
    )
    const [runningSectionCollapsed, setRunningSectionCollapsed] = useState(false)
    const [pinnedSectionCollapsed, setPinnedSectionCollapsed] = useState(false)
    // Folds made while filtering last only as long as the filter, matching
    // group headers. Persistent section collapse must not move underneath a
    // click that isFiltering currently forces open.
    const [filterRunningSectionCollapsed, setFilterRunningSectionCollapsed] = useState(false)
    const pinnedFilterAfterJump = showBlockedOnly || listView.unreadOnly || timeRange !== null
        || activeMachineFilter !== null || listView.status !== 'all' || listView.onlineMachinesOnly
    const pinnedFiltering = ephemeralFilter || pinnedFilterAfterJump
    const [foldedPinnedIds, setFoldedPinnedIds] = useState<ReadonlySet<string> | null>(null)
    const [filterBlockedSectionCollapsed, setFilterBlockedSectionCollapsed] = useState(false)
    useEffect(() => {
        if (isFiltering) return
        setFilterRunningSectionCollapsed(false)
        setFilterBlockedSectionCollapsed(false)
    }, [isFiltering])
    useEffect(() => {
        if (!isFiltering) return
        // Any menu filter change can widen or reshape the match set while
        // another filter keeps the list narrowed. A temporary fold from the
        // previous set must not keep newly matching rows hidden. Search
        // inputs have their own reset below; this covers the combined menu
        // and the machine scope that AND-composes with it.
        setFilterRunningSectionCollapsed(false)
        setFilterBlockedSectionCollapsed(false)
    }, [
        isFiltering,
        listView.unreadOnly,
        listView.status,
        listView.onlineMachinesOnly,
        showScratchlistOnly,
        showActiveOnly,
        showWorkingOnly,
        showBlockedOnly,
        activeMachineFilter,
    ])
    useEffect(() => {
        setFoldedPinnedIds(null)
    }, [pinnedFiltering, listView.unreadOnly, listView.status, listView.onlineMachinesOnly,
        showScratchlistOnly, showActiveOnly, showWorkingOnly, showBlockedOnly, activeMachineFilter])
    useEffect(() => {
        // Applying or editing a date range starts a new search even without text.
        if (timeRange?.start !== undefined) setFoldedPinnedIds(null)
    }, [timeRange?.start, timeRange?.end])
    const resetPinnedForSearch = useEffectEvent(() => {
        // Clearing search under another filter can leave exactly the same pins.
        // Keep their explicit fold unless the wider results reveal another pin.
        if (normalizedQuery.length > 0 || globalPinnedSessions.some(session => !foldedPinnedIds?.has(session.id))) {
            setFoldedPinnedIds(null)
        }
    })
    // A layout effect, because an Enter right after typing already needs the unfolded rows.
    useLayoutEffect(() => {
        // A fold made under another filter must not hide the new search matches.
        // `isSearchFiltering` alone is not enough: a text query starting (or
        // changing) while a date range is already active — or vice versa —
        // leaves it `true` throughout, so the effect must also react to the
        // underlying query/range inputs. Match mode (default/exclude) and
        // search mode (metadata/content) change which rows match without
        // touching the query or dates at all, so they need the same
        // treatment — a query held steady while toggling Exclude must still
        // reveal whatever newly matches. Clearing the last search constraint
        // makes isSearchFiltering false while another filter can keep the
        // list narrowed, so that wider match set needs the same reveal.
        resetPinnedForSearch()
        if (!isSearchFiltering && !isFiltering) return
        setFilterRunningSectionCollapsed(false)
        setFilterBlockedSectionCollapsed(false)
    }, [isSearchFiltering, isFiltering, normalizedQuery, customStart, customEnd, searchMode, searchMatchMode])
    const runningSectionCollapsedNow = isFiltering ? filterRunningSectionCollapsed : runningSectionCollapsed
    const blockedSectionCollapsedNow = isFiltering ? filterBlockedSectionCollapsed : blockedSectionCollapsed
    const pinnedSectionOpen = pinnedFiltering ? foldedPinnedIds === null : !pinnedSectionCollapsed
    const togglePinnedSection = () => {
        if (pinnedFiltering) {
            setFoldedPinnedIds(ids => ids ? null : new Set(globalPinnedSessions.map(session => session.id)))
        } else {
            setPinnedSectionCollapsed(value => !value)
        }
    }
    const autoExpandedSelectedSessionKeyRef = useRef<string | null>(null)
    const previousSelection = useRef(selectedSessionId)
    const groupOverrides = ephemeralFilter ? filterCollapseOverrides : collapseOverrides
    const isGroupCollapsed = (group: SessionGroup): boolean => {
        const override = groupOverrides.get(group.key)
        if (override !== undefined) return override
        // Keep matching groups open by default while filtering. Explicit
        // header clicks use a temporary override for the active filter.
        if (ephemeralFilter) return false
        if (savedFolds.has(group.key)) return true
        // Archived-only would otherwise collapse every group (none has an
        // active session), hiding exactly what was asked for.
        if (listView.status === 'archived') return false
        // Unread-only would otherwise fold unread rows into quiet collapsed groups.
        if (listView.unreadOnly) return false
        const hasSelectedSession = folderSelectedId
            ? group.sessions.some(session => session.id === folderSelectedId)
            : false
        // An active member keeps the folder open, as its own row did.
        const hasActiveMember = group.sessions.some(session =>
            groupMembersByLeader.get(session.id)?.some(member => member.active) ?? false
        )
        return !group.hasActiveSession && !hasActiveMember && !group.hasPinnedSession && !hasSelectedSession
    }

    const toggleGroup = (groupKey: string, isCollapsed: boolean) => {
        if (foldKey && !ephemeralFilter && !searchDialogOpen) {
            const closed = readClosedProjects(foldKey)
            if (isCollapsed) closed.delete(groupKey)
            else closed.add(groupKey)
            try {
                localStorage.setItem(foldKey, JSON.stringify([...closed]))
                setFoldRevision(n => n + 1)
            } catch { /* in-memory override still works */ }
        }
        const setOverrides = ephemeralFilter ? setFilterCollapseOverrides : setCollapseOverrides
        setOverrides(prev => {
            const next = new Map(prev)
            next.set(groupKey, !isCollapsed)
            return next
        })
    }

    useEffect(() => {
        if (ephemeralFilter) return
        setFilterCollapseOverrides(prev => prev.size === 0 ? prev : new Map())
    }, [ephemeralFilter])

    // Per-group reveal cap for paginated session previews. Absent = the configured
    // preview limit; expand/collapse controls move the cap by one preview-sized batch.
    const [sessionVisibleCounts, setSessionVisibleCounts] = useState<Map<string, number>>(
        () => new Map()
    )

    // Opening a member reopens a list that was folded by hand earlier.
    const lastSelectedMember = useRef<{ id: string; leaderId: string } | null>(null)
    const selectedMemberLeaderId = selectedSessionId
        ? sessionGroupLayout.leaderIdByMember.get(selectedSessionId)
        : undefined
    useEffect(() => {
        if (lastSelectedMember.current?.id !== selectedSessionId) lastSelectedMember.current = null
        if (!selectedSessionId || !selectedMemberLeaderId || lastSelectedMember.current?.leaderId === selectedMemberLeaderId) return
        lastSelectedMember.current = { id: selectedSessionId, leaderId: selectedMemberLeaderId }
        setMemberListOverrides(prev => {
            if (prev.get(selectedMemberLeaderId) !== false) return prev
            const next = new Map(prev)
            next.delete(selectedMemberLeaderId)
            return next
        })
    }, [selectedSessionId, selectedMemberLeaderId])

    const getGroupVisibleCount = (group: SessionGroup): number => {
        return sessionVisibleCounts.get(group.key) ?? sessionPreviewLimit
    }

    const showMoreSessions = (group: SessionGroup) => {
        setSessionVisibleCounts(prev => {
            const currentLimit = Math.min(
                prev.get(group.key) ?? sessionPreviewLimit,
                group.sessions.length
            )
            const visibleSessions = getVisibleSessionPreview(group.sessions, {
                selectedSessionId: folderSelectedId,
                limit: currentLimit,
                isUnread: rowPreviewIsUnread,
                isRequired: rowHasWaitingMember
            })
            const nextLimit = getExpandedSessionPreviewLimit(
                group.sessions,
                visibleSessions,
                currentLimit,
                sessionPreviewLimit
            )
            if (nextLimit === currentLimit) return prev
            const next = new Map(prev)
            next.set(group.key, nextLimit)
            return next
        })
    }

    const showFewerSessions = (group: SessionGroup, previousLimit: number) => {
        setSessionVisibleCounts(prev => {
            const next = new Map(prev)
            if (previousLimit <= sessionPreviewLimit) {
                next.delete(group.key)
            } else {
                next.set(group.key, previousLimit)
            }
            return next
        })
    }

    const getVisibleGroupSessions = (group: SessionGroup): SessionSummary[] => {
        return getVisibleSessionPreview(
            group.sessions,
            {
                selectedSessionId: folderSelectedId,
                limit: getGroupVisibleCount(group),
                isUnread: rowPreviewIsUnread,
                isRequired: rowHasWaitingMember
            }
        )
    }

    const renderPinnedSection = ({
        sectionKey,
        titleKey,
        collapsed,
        onToggle,
        pulse,
        count,
        bucketKeys,
    }: {
        sectionKey: string
        titleKey: string
        collapsed: boolean
        onToggle: () => void
        pulse: boolean
        count: number
        bucketKeys: RunningBucketKey[]
    }) => {
        if (count === 0) {
            return null
        }
        return (
            <div key={sectionKey}>
                <div
                    className="group/running flex min-w-0 w-full select-none cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1.5 transition-colors hover:bg-[var(--app-secondary-bg)]"
                    role="button"
                    tabIndex={0}
                    aria-expanded={!collapsed}
                    onClick={onToggle}
                    onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault()
                            onToggle()
                        }
                    }}
                    title={t(titleKey)}
                >
                    <ChevronIcon className="h-3 w-3 shrink-0 text-[var(--app-hint)]/70" collapsed={collapsed} />
                    <span className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center">
                        <LowRatePulseDot
                            pulse={pulse}
                            className="h-1.5 w-1.5 rounded-full bg-[var(--app-badge-success-text)]"
                        />
                    </span>
                    <span className="min-w-0 flex-1 truncate text-xs font-semibold text-[var(--app-fg)]">
                        {t(titleKey)}
                    </span>
                    <span className="shrink-0 text-[11px] tabular-nums text-[var(--app-hint)]/80">
                        {count}
                    </span>
                </div>
                <CollapsiblePanel open={!collapsed}>
                    <div className="flex flex-col gap-0.5 py-1">
                        {bucketKeys.map((bucketKey) => {
                            const bucket = RUNNING_BUCKETS.find((b) => b.key === bucketKey)
                            const sessions = runningSessions[bucketKey]
                            if (!bucket || sessions.length === 0) {
                                return null
                            }
                            return (
                                <div key={bucketKey}>
                                    <div className={`flex items-center gap-1 px-1 pt-1 pb-0.5 text-[11px] font-medium ${bucket.colorClass}`}>
                                        <LowRatePulseDot
                                            pulse={bucket.pulse}
                                            className="h-1.5 w-1.5 shrink-0 rounded-full bg-current"
                                        />
                                        {t(bucket.labelKey)} ({sessions.length})
                                    </div>
                                    {sessions.map((s) => (
                                        <Fragment key={s.id}>
                                        <SessionItem
                                            onRequestDelete={setDeleteTarget}
                                            session={s}
                                            onSelect={props.onSelect}
                                            getSelectedSessionId={getSelectedSessionId}
                                            showPath={false}
                                            api={api}
                                            features={features}
                                            prNowMs={prNowMs}
                                            titleSuggestionAvailable={titleSuggestionAvailable}
                                            selected={s.id === selectedSessionId}
                                            showDetailedStatus={showDetailedStatus}
                                            inRunningSection
                                            projectLabel={getSessionProjectLabel(getSessionProjectPath(s.metadata) ?? 'Other')}
                                            machineLabel={showMachineFilterBar && activeMachineFilter === null
                                                ? resolveMachineLabel(s.metadata?.machineId ?? null)
                                                : undefined}
                                            contentSnippet={contentSnippetBySessionId.get(s.id)}
                                            contentSearchTruncated={contentSearchTruncatedBySessionId.has(s.id)}
                                            targetMessageId={contentTargetMessageIdBySessionId.get(s.id)}
                                            targetMessageQuery={contentSearchActive ? normalizedQuery : undefined}
                                            lastSeenVersion={lastSeenVersion}
                                            showStoppedTime={stoppedTimeShown}
                                            {...getGroupRowProps(s)}
                                            quickUnpinPending={quickUnpinPendingIds.has(s.id)}
                                            reopening={reopeningIds.has(s.id)}
                                            quickArchivePending={quickArchivePendingIds.has(s.id)}
                                        />
                                        {renderGroupMembers(s)}
                                        </Fragment>
                                    ))}
                                </div>
                            )
                        })}
                    </div>
                </CollapsiblePanel>
            </div>
        )
    }

    const getNewSessionInGroup = (group: SessionGroup) => (
        onNewSessionInDirectory && group.directory !== 'Other'
            ? () => onNewSessionInDirectory({ machineId: group.machineId, directory: group.directory })
            : undefined
    )

    const renderNewSessionInGroupButton = (group: SessionGroup) => {
        const onNew = getNewSessionInGroup(group)
        return onNew ? (
            <button
                type="button"
                onClick={(event) => {
                    event.stopPropagation()
                    onNew()
                }}
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[var(--app-hint)] opacity-70 [@media(hover:hover)_and_(pointer:fine)]:opacity-0 transition-opacity duration-150 group-hover/project:opacity-100 focus-visible:opacity-100 hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-link)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"
                title={t('sessions.group.new')}
                aria-label={t('sessions.group.new')}
            >
                <PlusIcon className="h-3.5 w-3.5" />
            </button>
        ) : null
    }

    const renderActionOnlyGroupHeader = (group: SessionGroup) => {
        const projectTitle = projectGroupTitles.get(group.key) ?? group.displayName
        // With multiple machines in the unfiltered view, display a muted
        // machine label beside the project title.
        const machineLabel = showMachineFilterBar && activeMachineFilter === null
            ? resolveMachineLabel(group.machineId)
            : null
        const fullDisplayName = machineLabel ? `${projectTitle} · ${machineLabel}` : projectTitle
        return (
            <div key={group.key} data-session-scroll-anchor className="pt-1 first:pt-0">
                <ProjectGroupRow
                    className="group/project sticky top-0 z-10 flex min-w-0 w-full select-none items-center gap-1.5 rounded-lg bg-[var(--app-bg)] px-2 py-1.5 text-left transition-colors hover:bg-[var(--app-secondary-bg)]"
                    directory={group.directory}
                    displayName={fullDisplayName}
                    sessions={projectSessionsByKey.get(group.key) ?? group.sessions}
                    api={api}
                    onNewSession={getNewSessionInGroup(group)}
                >
                    <FolderIcon className="h-3.5 w-3.5 shrink-0 text-[var(--app-hint)]" />
                    <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
                        <span className="min-w-0 truncate text-xs font-semibold text-[var(--app-fg)]">
                            {projectTitle}
                        </span>
                        {machineLabel ? (
                            <>
                                <span className="shrink-0 text-[11px] text-[var(--app-hint)]/60" aria-hidden="true">·</span>
                                <span className="min-w-0 truncate text-[11px] text-[var(--app-hint)]">
                                    {machineLabel}
                                </span>
                            </>
                        ) : null}
                    </div>
                    <CopyPathButton path={group.directory} className="opacity-0 group-hover/project:opacity-100 focus-visible:opacity-100 transition-opacity duration-150" />
                    {renderNewSessionInGroupButton(group)}
                </ProjectGroupRow>
            </div>
        )
    }

    const isMemberListOpen = (leaderId: string, members: SessionSummary[]): boolean => {
        // Filtered lists show members because they matched, whatever was
        // folded in the normal view.
        if (isFiltering) return filterMemberListOverrides.get(leaderId) ?? true
        const override = memberListOverrides.get(leaderId)
        if (override !== undefined) return override
        return savedOpenMemberLists.has(leaderId)
            || members.some(member => member.id === selectedSessionId)
    }

    const toggleMemberList = (leaderId: string, isOpen: boolean) => {
        if (isFiltering) {
            setFilterMemberListOverrides(prev => new Map(prev).set(leaderId, !isOpen))
            return
        }
        if (memberListKey && !searchDialogOpen) {
            const open = readClosedProjects(memberListKey)
            if (isOpen) open.delete(leaderId)
            else open.add(leaderId)
            try {
                localStorage.setItem(memberListKey, JSON.stringify([...open]))
                setFoldRevision(n => n + 1)
            } catch { /* in-memory override still works */ }
        }
        setMemberListOverrides(prev => new Map(prev).set(leaderId, !isOpen))
    }
    toggleMemberListRef.current = toggleMemberList

    /** What a group leader's row shows about its members, and the whole group for dissolving it. */
    const getGroupRowProps = (leader: SessionSummary): Pick<SessionItemProps, 'groupSummary' | 'groupMembers' | 'onToggleGroup'> => {
        // Same blocked-exclusion as renderGroupMembers (#2730): a blocked
        // member floats into the Blocked section on its own, so it must not
        // also inflate the leader's own count/waiting/working summary here.
        // `allMembers` stays unfiltered — dissolving the group still needs
        // to know about every member, blocked or not.
        const members = (groupMembersByLeader.get(leader.id) ?? [])
            .filter((member) => !blockedSectionIds.has(member.id))
        const allMembers = allGroupMembersByLeader.get(leader.id) ?? []
        if (members.length === 0) {
            if (allMembers.length === 0) return {}
            // Nothing is nested here. Members shown elsewhere (pinned or
            // Blocked) still count; members the filters hide do not. The
            // group action stays either way.
            const shownCount = shownGroupMembersByLeader.get(leader.id)?.length ?? 0
            return shownCount === 0 ? { groupMembers: allMembers } : {
                groupSummary: { memberCount: shownCount, waiting: 0, working: 0, unread: 0, open: null },
                groupMembers: allMembers,
            }
        }
        const status = summarizeGroupMembers(members, isSessionUnread, api?.hubClock?.now())
        return {
            groupSummary: { memberCount: members.length, ...status, open: isMemberListOpen(leader.id, members) },
            groupMembers: allMembers,
            onToggleGroup,
        }
    }

    const renderGroupSessionItem = (s: SessionSummary, labels?: { projectLabel?: string; machineLabel?: string }) => (
        <SessionItem
            onRequestDelete={setDeleteTarget}
            session={s}
            onSelect={props.onSelect}
            getSelectedSessionId={getSelectedSessionId}
            showPath={false}
            api={api}
            features={features}
            prNowMs={prNowMs}
            titleSuggestionAvailable={titleSuggestionAvailable}
            selected={s.id === selectedSessionId}
            showDetailedStatus={showDetailedStatus}
            projectLabel={labels?.projectLabel}
            machineLabel={labels?.machineLabel}
            contentSnippet={contentSnippetBySessionId.get(s.id)}
            contentSearchTruncated={contentSearchTruncatedBySessionId.has(s.id)}
            targetMessageId={contentTargetMessageIdBySessionId.get(s.id)}
            targetMessageQuery={contentSearchActive ? normalizedQuery : undefined}
            lastSeenVersion={lastSeenVersion}
            showStoppedTime={stoppedTimeShown}
            // Labels are passed for nested members only; members never lead here.
            {...(labels ? {} : getGroupRowProps(s))}
            quickUnpinPending={quickUnpinPendingIds.has(s.id)}
            reopening={reopeningIds.has(s.id)}
            quickArchivePending={quickArchivePendingIds.has(s.id)}
        />
    )

    /** The members of a session group, folded under their leader's row. */
    const renderGroupMembers = (leader: SessionSummary) => {
        // A blocked member floats into the Blocked section on its own
        // (#2730) — rendering it here too would double it on the screen.
        // Filtered rather than left to the caller: every renderGroupMembers
        // call site (Pinned, directory groups, Blocked itself) would
        // otherwise need to know about blockedSectionIds too. The leader's
        // own row (getGroupRowProps, below) applies the same filter to its
        // count/toggle summary.
        const members = (groupMembersByLeader.get(leader.id) ?? [])
            .filter((member) => !blockedSectionIds.has(member.id))
        if (members.length === 0) return null
        const open = isMemberListOpen(leader.id, members)
        const leaderProject = getSessionProjectPath(leader.metadata) ?? 'Other'
        const leaderMachineId = leader.metadata?.machineId ?? null
        // The leader row carries the count and the toggle; members indent
        // under its title so they read as nested.
        // A later flat mode replaces this indent with a parent chip on
        // .session-row-meta, budgeted at SESSION_ROW_PARENT_AFFORDANCE_REM
        // (1.75rem). Do not reserve that width until the chip exists.
        return (
            <div className="pl-[2.125rem]" data-testid="session-group-members">
                <CollapsiblePanel open={open}>
                    <div className="flex flex-col gap-0.5 pb-1">
                        {[...members].sort((a, b) => {
                            // Project pins lead, as they do among ordinary project rows.
                            if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1
                            return searchScoreIndex && hasTextQuery
                                ? compareSessionsBySearchRelevance(a, b, searchScoreIndex)
                                : listComparator(a, b)
                        }).map((member) => {
                            // A member working somewhere else says where.
                            const memberProject = getSessionProjectPath(member.metadata) ?? 'Other'
                            const memberMachineId = member.metadata?.machineId ?? null
                            return (
                                <Fragment key={member.id}>
                                    {renderGroupSessionItem(member, {
                                        projectLabel: memberProject !== leaderProject
                                            ? getSessionProjectLabel(memberProject)
                                            : undefined,
                                        machineLabel: memberMachineId !== leaderMachineId
                                            ? resolveMachineLabel(memberMachineId)
                                            : undefined
                                    })}
                                </Fragment>
                            )
                        })}
                    </div>
                </CollapsiblePanel>
            </div>
        )
    }

    const renderDirectoryGroup = (group: SessionGroup) => {
        const isCollapsed = isGroupCollapsed(group)
        const visibleGroupSessions = getVisibleGroupSessions(group)
        const hiddenSessionCount = group.sessions.length - visibleGroupSessions.length
        const currentLimit = Math.min(
            getGroupVisibleCount(group),
            group.sessions.length
        )
        const requiredSessions = getVisibleSessionPreview(group.sessions, {
            selectedSessionId: folderSelectedId,
            limit: 0,
            isUnread: rowPreviewIsUnread,
            isRequired: rowHasWaitingMember
        })
        const previousLimit = getCollapsedSessionPreviewLimit(
            group.sessions, requiredSessions, currentLimit, sessionPreviewLimit
        )
        const previousGroupSessions = getVisibleSessionPreview(group.sessions, {
            selectedSessionId: folderSelectedId,
            limit: previousLimit,
            isUnread: rowPreviewIsUnread,
            isRequired: rowHasWaitingMember
        })
        const collapseCount = visibleGroupSessions.length - previousGroupSessions.length
        const canShowFewerSessions = previousLimit < currentLimit && collapseCount > 0
        const expandCount = Math.min(sessionPreviewLimit, hiddenSessionCount)
        const projectTitle = projectGroupTitles.get(group.key) ?? group.displayName
        // With multiple machines in the unfiltered view, display a muted
        // machine label beside the project title.
        const machineLabel = showMachineFilterBar && activeMachineFilter === null
            ? resolveMachineLabel(group.machineId)
            : null
        const fullDisplayName = machineLabel ? `${projectTitle} · ${machineLabel}` : projectTitle

        let totalSessionCount = 0
        let hasAttention = false
        let hasUnread = false
        for (const session of group.sessions) {
            totalSessionCount += 1
            if (session.active && (session.pendingRequestsCount ?? 0) > 0) hasAttention = true
            if (isSessionUnread(session)) hasUnread = true
            const members = groupMembersByLeader.get(session.id)
            if (members) {
                for (const member of members) {
                    totalSessionCount += 1
                    if (member.active && (member.pendingRequestsCount ?? 0) > 0) hasAttention = true
                    if (isSessionUnread(member)) hasUnread = true
                }
            }
        }

        return (
            <div key={group.key} data-session-scroll-anchor className="pt-1 first:pt-0">
                <ProjectGroupRow
                    className="group/project sticky top-0 z-10 flex min-w-0 w-full select-none cursor-pointer items-center gap-1.5 rounded-lg bg-[var(--app-bg)] px-2 py-1.5 text-left transition-colors hover:bg-[var(--app-secondary-bg)]"
                    directory={group.directory}
                    displayName={fullDisplayName}
                    sessions={projectSessionsByKey.get(group.key) ?? group.sessions}
                    api={api}
                    onClick={() => toggleGroup(group.key, isCollapsed)}
                    expanded={!isCollapsed}
                    onNewSession={getNewSessionInGroup(group)}
                >
                    <ChevronIcon className="h-3 w-3 shrink-0 text-[var(--app-hint)]/70" collapsed={isCollapsed} />
                    <FolderIcon className="h-3.5 w-3.5 shrink-0 text-[var(--app-hint)]" />
                    <div className="flex min-w-0 flex-1 items-baseline gap-1.5">
                        <span className="min-w-0 truncate text-xs font-semibold text-[var(--app-fg)]">
                            {projectTitle}
                        </span>
                        {machineLabel ? (
                            <>
                                <span className="shrink-0 text-[11px] text-[var(--app-hint)]/60" aria-hidden="true">·</span>
                                <span className="min-w-0 truncate text-[11px] text-[var(--app-hint)]">
                                    {machineLabel}
                                </span>
                            </>
                        ) : null}
                    </div>
                    <CopyPathButton path={group.directory} className="opacity-0 group-hover/project:opacity-100 focus-visible:opacity-100 transition-opacity duration-150" />
                    {renderNewSessionInGroupButton(group)}
                    {isCollapsed && hasAttention ? (
                        <span
                            data-testid="project-group-attention-dot"
                            className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--app-badge-warning-text)]"
                            aria-hidden="true"
                        />
                    ) : isCollapsed && hasUnread ? (
                        <span
                            data-testid="project-group-unread-dot"
                            className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--app-link)]"
                            aria-hidden="true"
                        />
                    ) : null}
                    <span className="shrink-0 text-[11px] tabular-nums text-[var(--app-hint)]/80">
                        {totalSessionCount}
                    </span>
                </ProjectGroupRow>

                {/* Sessions. Spacing lives inside the panels so folded rows take no room. */}
                <div className="flex flex-col" data-open={!isCollapsed || undefined}>
                    <CollapsiblePanel open={!isCollapsed}>
                        <div className="h-1" />
                    </CollapsiblePanel>
                    {visibleGroupSessions.map((s, index) => (
                        <CollapsiblePanel key={s.id} open={!isCollapsed}>
                            {shouldShowPinnedDivider(visibleGroupSessions, index) ? (
                                <CollapsiblePanel open={!isCollapsed}>
                                    <div
                                        data-testid="session-pin-divider"
                                        className="ml-2.5 mr-2 mb-1.5 mt-1 border-t border-[var(--app-border)]"
                                        aria-hidden="true"
                                    />
                                </CollapsiblePanel>
                            ) : null}
                            <div className="pb-0.5">
                                {renderGroupSessionItem(s)}
                                {renderGroupMembers(s)}
                            </div>
                        </CollapsiblePanel>
                    ))}
                    {group.sessions.length > sessionPreviewLimit && (hiddenSessionCount > 0 || canShowFewerSessions) ? (
                        <CollapsiblePanel open={!isCollapsed}>
                            <div className="ml-2.5 mr-2 mt-1 mb-1.5 flex gap-1.5">
                                {canShowFewerSessions ? (
                                    <button
                                        type="button"
                                        onClick={() => showFewerSessions(group, previousLimit)}
                                        className="flex min-w-0 flex-1 items-center justify-center gap-1 rounded-md border border-dashed border-[var(--app-border)] px-2 py-1 text-center text-xs text-[var(--app-hint)] transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]"
                                    >
                                        <SessionPreviewArrowIcon direction="up" className="h-3 w-3 shrink-0" />
                                        {t('sessions.group.collapse', { n: collapseCount })}
                                    </button>
                                ) : null}
                                {hiddenSessionCount > 0 ? (
                                    <button
                                        type="button"
                                        onClick={() => showMoreSessions(group)}
                                        className="flex min-w-0 flex-1 items-center justify-center gap-1 rounded-md border border-dashed border-[var(--app-border)] px-2 py-1 text-center text-xs text-[var(--app-hint)] transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)]"
                                    >
                                        <SessionPreviewArrowIcon direction="down" className="h-3 w-3 shrink-0" />
                                        {t('sessions.group.expand', { n: expandCount })}
                                    </button>
                                ) : null}
                            </div>
                        </CollapsiblePanel>
                    ) : null}
                    <CollapsiblePanel open={!isCollapsed}>
                        <div className="h-0.5" />
                    </CollapsiblePanel>
                </div>
            </div>
        )
    }

    // Auto-expand group containing the selected session only when
    // the selected-session/group pair changes. Without this guard, every live
    // session-list refresh (for example tool-call updates from a running selected
    // session) reopens a path the user just collapsed.
    useEffect(() => {
        if (!selectedSessionId) {
            autoExpandedSelectedSessionKeyRef.current = null
            previousSelection.current = selectedSessionId
            return
        }

        // Pinned "in progress" sessions are not rendered inside directory
        // groups, so only auto-expand when the selected session actually lives
        // in a visible group. Using `allGroups` here would expand the group
        // below whenever a running session is opened.
        const group = groups.find(g =>
            g.sessions.some(s => s.id === folderSelectedId)
        )
        if (!group) {
            // Selecting a row in a floating bucket is real navigation now,
            // not a second navigation when the job expires and the row moves.
            if (machineFilteredSessions.some(s => s.id === selectedSessionId)) previousSelection.current = selectedSessionId
            if (!isFiltering) autoExpandedSelectedSessionKeyRef.current = null
            return
        }

        const autoExpandKey = `${selectedSessionId}::${group.key}`
        if (autoExpandedSelectedSessionKeyRef.current === autoExpandKey) return
        autoExpandedSelectedSessionKeyRef.current = autoExpandKey

        const movedWithoutNavigation = previousSelection.current === selectedSessionId
        previousSelection.current = selectedSessionId
        if (movedWithoutNavigation && (groupOverrides.get(group.key) === true || (!ephemeralFilter && savedFolds.has(group.key)))) return
        const setOverrides = ephemeralFilter ? setFilterCollapseOverrides : setCollapseOverrides
        setOverrides(prev => expandSelectedSessionCollapseOverrides(prev, group))
    }, [selectedSessionId, folderSelectedId, groups, machineFilteredSessions, isFiltering, ephemeralFilter, savedFolds, groupOverrides])

    // Keep a keyboard-unpinned row reachable when it moves into a collapsed or
    // truncated destination section, or fall back to a visible row if removed.
    useLayoutEffect(() => {
        const target = quickUnpinFocusRef.current
        if (!target) return

        const activeEl = document.activeElement
        const activeRowId = activeEl instanceof Element
            ? activeEl.closest('[data-session-row-id]')?.getAttribute('data-session-row-id')
            : null
        if (activeEl && activeEl !== document.body && activeRowId !== target.sessionId) {
            quickUnpinFocusRef.current = null
            return
        }

        // The request can settle before the refetched list renders. Keep the
        // target until the list shows the row unpinned; if the refresh leaves
        // it pinned, `handleQuickUnpin` drops the target instead.
        const targetSession = props.sessions.find((session) => session.id === target.sessionId)
        if (targetSession && !targetSession.pinned && !targetSession.globalPinned) target.unpinned = true
        const settled = !target.pending && target.unpinned

        if (globalPinnedSessions.some((session) => session.id === target.sessionId)) {
            if (settled) quickUnpinFocusRef.current = null
            return
        }

        // An unpinned member returns to its group: reveal the member list,
        // then the leader's row wherever it lives. A member that is itself
        // blocked floats into Blocked independently (#2730's exclusion from
        // the leader's nested member list) — it never resolves through its
        // leader, so the leader-nesting branch below must not run for it.
        const targetLeaderId = sessionGroupLayout.leaderIdByMember.get(target.sessionId)
        const targetIsBlocked = blockedSectionSessions.some((session) => session.id === target.sessionId)
        const revealId = (targetLeaderId && !targetIsBlocked) ? targetLeaderId : target.sessionId
        if (targetLeaderId && !targetIsBlocked) {
            if (!isMemberListOpen(targetLeaderId, groupMembersByLeader.get(targetLeaderId) ?? [])) {
                // The member's row mounts on the next pass; keep the target until then.
                const setOverrides = isFiltering ? setFilterMemberListOverrides : setMemberListOverrides
                setOverrides(prev => new Map(prev).set(targetLeaderId, true))
                return
            }
            if (globalPinnedSessions.some((session) => session.id === targetLeaderId)) {
                if (settled) quickUnpinFocusRef.current = null
                return
            }
        }

        const inRunning = [...runningSessions.jobs, ...runningSessions.working, ...runningSessions.pending]
            .some((session) => session.id === revealId)
        if (inRunning) {
            if (runningSectionCollapsedNow) {
                if (isFiltering) setFilterRunningSectionCollapsed(false)
                else setRunningSectionCollapsed(false)
                return
            }
            // Nested members only react to their own member-list panel. After
            // In progress reopens, that inner panel stays open, so the row
            // effect does not rerun and focus would otherwise stay on body.
            if (revealId !== target.sessionId) {
                const row = scrollContainerRef.current?.querySelector<HTMLElement>(
                    `button[data-session-scroll-anchor][data-session-id="${target.sessionId}"]`
                )
                if (row && !row.closest('.collapsible-panel:not([data-open])') && document.activeElement !== row) {
                    row.focus({ preventScroll: true })
                }
            }
            if (settled) quickUnpinFocusRef.current = null
            return
        }

        // A globally-pinned blocker keyboard-unpinned here moves into Blocked
        // (#1717 cold-review round 25) — a destination this effect did not
        // know about, so it fell through to the generic fallback below,
        // which treats the move as a removal: focus landed on some other
        // control and the row stayed hidden behind a collapsed panel.
        // `revealId` covers the case where the unpinned member itself isn't
        // blocked but renders nested under a leader that is — the member-list
        // branch above already opened that nesting; this still needs to
        // reveal the Blocked section itself (#1996 cold-review).
        if (blockedSectionSessions.some((session) => session.id === target.sessionId || session.id === revealId)) {
            if (blockedSectionCollapsedNow) {
                if (isFiltering) setFilterBlockedSectionCollapsed(false)
                else setBlockedSectionCollapsed(false)
                return
            }
            // The member's own row only reacts to its nearest CollapsiblePanel
            // ancestor (the member list) opening — it has no dependency on the
            // outer Blocked section's panel, which can still be closed on the
            // pass where the member list first opens and never reopen again
            // once both are open (nothing in the row's own deps changes after
            // that). Focus from here once the Blocked section is confirmed
            // open, the same way the generic fallback below finds a row.
            if (revealId !== target.sessionId) {
                const row = scrollContainerRef.current?.querySelector<HTMLElement>(
                    `button[data-session-scroll-anchor][data-session-id="${target.sessionId}"]`
                )
                if (row && !row.closest('.collapsible-panel:not([data-open])') && document.activeElement !== row) {
                    row.focus({ preventScroll: true })
                }
            }
            if (settled) quickUnpinFocusRef.current = null
            return
        }

        const targetGroup = groups.find((group) =>
            group.sessions.some((session) => session.id === revealId)
        )
        if (targetGroup) {
            const collapsed = isGroupCollapsed(targetGroup)
            let expanding = false
            if (collapsed) {
                expanding = true
                const setOverrides = ephemeralFilter ? setFilterCollapseOverrides : setCollapseOverrides
                setOverrides((prev) => expandSelectedSessionCollapseOverrides(prev, targetGroup))
            }

            const targetIndex = targetGroup.sessions.findIndex((session) => session.id === revealId)
            if (targetIndex >= 0 && !getVisibleGroupSessions(targetGroup).some((session) => session.id === revealId)) {
                expanding = true
                const neededLimit = targetIndex + 1
                setSessionVisibleCounts((prev) => {
                    if (neededLimit <= (prev.get(targetGroup.key) ?? sessionPreviewLimit)) return prev
                    const next = new Map(prev)
                    next.set(targetGroup.key, Math.min(neededLimit, targetGroup.sessions.length))
                    return next
                })
            }
            if (!expanding && settled) {
                quickUnpinFocusRef.current = null
            }
            return
        }

        if (!activeEl || activeEl === document.body) {
            const container = scrollContainerRef.current
            const findVisible = (selector: string) =>
                Array.from(container?.querySelectorAll<HTMLElement>(selector) ?? [])
                    .find((el) => !el.closest('.collapsible-panel:not([data-open])'))
            const fallback = findVisible('button[data-session-scroll-anchor]')
                ?? findVisible('[role="button"], button')
            fallback?.focus({ preventScroll: true })
        }
        quickUnpinFocusRef.current = null
    }, [
        globalPinnedSessions, runningSessions, groups, runningSectionCollapsed, runningSectionCollapsedNow,
        blockedSectionSessions, blockedSectionCollapsed, blockedSectionCollapsedNow,
        collapseOverrides, filterCollapseOverrides, sessionVisibleCounts,
        isFiltering, ephemeralFilter, selectedSessionId, folderSelectedId, sessionPreviewLimit, rowPreviewIsUnread, rowHasWaitingMember,
        sessionGroupLayout, memberListOverrides, filterMemberListOverrides, savedOpenMemberLists,
    ])

    // Clean up stale collapse overrides
    useEffect(() => {
        setCollapseOverrides(prev => {
            if (prev.size === 0) return prev
            const next = new Map(prev)
            const knownKeys = new Set<string>()
            for (const projectKey of projectSessionsByKey.keys()) {
                knownKeys.add(projectKey)
                knownKeys.add(`sessions::${projectKey}`)
            }
            let changed = false
            for (const key of next.keys()) {
                if (!knownKeys.has(key)) {
                    next.delete(key)
                    changed = true
                }
            }
            return changed ? next : prev
        })
    }, [projectSessionsByKey])

    // Clean up reveal caps for groups that no longer exist.
    useEffect(() => {
        setSessionVisibleCounts(prev => {
            if (prev.size === 0) return prev
            const next = new Map(prev)
            let changed = false
            for (const key of next.keys()) {
                if (!projectSessionsByKey.has(key)) {
                    next.delete(key)
                    changed = true
                }
            }
            return changed ? next : prev
        })
    }, [projectSessionsByKey])

    // The search control unmounts when the list empties; reset the expansion so
    // it cannot suppress header actions (or re-expand on its own when sessions
    // return) while no search control is rendered.
    const showSearch = props.sessions.length > 0
    useEffect(() => {
        if (!showSearch) setSearchExpanded(false)
    }, [showSearch])

    const hasSessionRows = groups.length > 0 || runningSessionTotal > 0
        || globalPinnedSessions.length > 0 || blockedSectionSessions.length > 0
    const showMachineLoading = machineListState === 'loading' || (machineListState === 'refreshing' && !hasSessionRows)
    const showHeaderRow = showSearch || renderHeader || Boolean(props.headerActions) || Boolean(props.toolbarExtras?.length)
    const sessionListRef = useRef<HTMLDivElement>(null)

    useEffect(() => () => {
        actionsObserverRef.current?.disconnect()
        searchMutationObserverRef.current?.disconnect()
    }, [])

    useLayoutEffect(() => {
        const hasQuery = searchQuery.length > 0
        if (prevSearchExpandedRef.current !== searchExpanded || prevHasQueryRef.current !== hasQuery) {
            prevSearchExpandedRef.current = searchExpanded
            prevHasQueryRef.current = hasQuery
            searchChromeDirtyRef.current = true
            const searchNode = headerRowRef.current?.querySelector<HTMLElement>('[data-testid="session-list-search"]') ?? null
            syncSearchChromeObservers(searchNode)
        }
        const search = headerRowRef.current?.querySelector<HTMLElement>('[data-testid="session-list-search"]')
        if (searchChromeDirtyRef.current || typeof ResizeObserver === 'undefined') {
            searchChromeDirtyRef.current = false
            const hasRO = typeof ResizeObserver !== 'undefined'
            const nextChrome = search && search.dataset.expanded !== 'true'
                ? measureSearchChrome(search, hasRO ? (el, width) => {
                    searchElementSizesRef.current.set(el, { width, height: 0 })
                } : undefined)
                : 0
            if (hasRO && search && search.dataset.expanded !== 'true') {
                const searchWidth = search.offsetWidth || search.clientWidth || (Number.parseFloat(search.style.minWidth) || nextChrome)
                searchElementSizesRef.current.set(search, { width: searchWidth, height: 0 })
            }
            setSearchChromePx((previous) => previous === nextChrome ? previous : nextChrome)
        }
        const root = toolbarMeasureRef.current
        if (!root) return
        const next: Record<string, number> = {}
        for (const node of root.querySelectorAll<HTMLElement>('[data-measure-id]')) {
            const id = node.dataset.measureId
            if (!id || id === '__more') continue
            const width = node.offsetWidth
            if (width > 0) next[id] = width
        }
        setToolbarSlotWidths((previous) => {
            const previousKeys = Object.keys(previous)
            const nextKeys = Object.keys(next)
            if (previousKeys.length === nextKeys.length && nextKeys.every((key) => previous[key] === next[key])) {
                return previous
            }
            return next
        })
        const moreNode = root.querySelector<HTMLElement>('[data-measure-id="__more"]')
        const parsedGap = Number.parseFloat(getComputedStyle(root).columnGap)
        const morePx = moreNode && moreNode.offsetWidth > 0 ? moreNode.offsetWidth : TOOLBAR_MORE_PX
        const gapPx = Number.isFinite(parsedGap) && parsedGap > 0 ? parsedGap : TOOLBAR_GAP_PX
        const blockedPx = blockedControlsRef.current?.offsetWidth ?? 0
        setToolbarChrome((previous) => (
            previous.morePx === morePx
            && previous.gapPx === gapPx
            && previous.blockedPx === blockedPx
                ? previous
                : { morePx, gapPx, blockedPx }
        ))
        // Reserve padding + gap + More so search cannot eat the trailing controls (#2040).
        const row = headerRowRef.current
        const rowBox = row && row.clientWidth > 0 ? row.clientWidth : toolbarRowBoxPx
        const rowStyle = row ? getComputedStyle(row) : null
        const rowPad = rowStyle
            ? (Number.parseFloat(rowStyle.paddingLeft) || 0) + (Number.parseFloat(rowStyle.paddingRight) || 0)
            : 0
        const trailing = gapPx
            + morePx
        const nextSearchMax = rowBox > 0 ? Math.max(0, rowBox - rowPad - trailing) : 0
        setSearchMaxPx((previous) => previous === nextSearchMax ? previous : nextSearchMax)
    })

    // Pull-to-refresh on the scrollable list. Touch-only gesture mirroring the
    // pull-to-load-older pattern in HappyThread; desktop has no overscroll
    // bounce to make a wheel pull feel right, so it stays on live updates.
    const scrollContainerRef = useRef<HTMLDivElement>(null)
    const searchResultRef = useRef<HTMLButtonElement | null>(null)
    // undefined is untouched; null marks a selection that disappeared.
    const searchResultKey = useRef<string | null | undefined>(undefined)
    const enterResult = useRef<{ key: string; fromFocusedRow: boolean } | null>(null)
    // Set directly, like the highlight: as state, the text would only change once the list catches up.
    const searchResultStatusRef = useRef<HTMLParagraphElement>(null)
    const searchResultsUnavailable = contentSearchActive
        && (!contentSearchReady || contentSearchLoading || contentSearchError || !contentSearchResponse)
    // Group leaders may be rendered solely to show where a match belongs.
    const keyboardMatchIds = useMemo(() => {
        if (!searchDialogOpen) return null
        const queryMatchIds = normalizedQuery ? new Set(visibleSessions.map(session => session.id)) : null
        const matches = machineFilteredSessions.filter(session => !queryMatchIds || queryMatchIds.has(session.id))
        return new Set(matches.map(session => session.id))
    }, [searchDialogOpen, normalizedQuery, visibleSessions, machineFilteredSessions])
    // A ref, because a key press can bring the list up to date and then needs its new rows.
    const keyboardMatchIdsRef = useRef(keyboardMatchIds)
    useLayoutEffect(() => {
        keyboardMatchIdsRef.current = keyboardMatchIds
    }, [keyboardMatchIds])
    const getSearchRows = useCallback((includeContext = false) => {
        const container = scrollContainerRef.current
        if (!container) return []
        const matchIds = keyboardMatchIdsRef.current
        return Array.from(container.querySelectorAll<HTMLButtonElement>('[data-session-row-id] > button.session-list-item'))
            .filter(row => {
                if (row.disabled || (!includeContext && matchIds && !matchIds.has(row.dataset.sessionId ?? ''))) return false
                const hiddenAncestor = row.closest('.collapsible-panel:not([data-open]), [hidden], [inert], [aria-hidden="true"]')
                // A nested dialog temporarily hides the search dialog from assistive technology.
                return !hiddenAncestor || !container.contains(hiddenAncestor)
            })
    }, [])

    const showSearchResult = useCallback((rows: HTMLButtonElement[], index: number) => {
        const row = rows[index] ?? null
        if (searchResultRef.current !== row) {
            searchResultRef.current?.removeAttribute('data-search-highlighted')
            searchResultRef.current = row
        }
        if (row && !row.hasAttribute('data-search-highlighted')) row.setAttribute('data-search-highlighted', '')
        const status = searchResultStatusRef.current
        const announcement = row ? `${index + 1}/${rows.length} — ${row.dataset.searchResultLabel ?? ''}` : ''
        if (status && status.textContent !== announcement) status.textContent = announcement
    }, [])

    const resetSearchResult = useCallback(() => {
        searchResultKey.current = undefined
        enterResult.current = null
        showSearchResult([], -1)
    }, [showSearchResult])
    useLayoutEffect(resetSearchResult, [searchExpanded, searchQuery, searchMode, searchDialogOpen, resetSearchResult])

    // Reconcile after either scope renders new rows, including live metadata changes.
    useLayoutEffect(() => {
        if (!searchDialogOpen || typeof searchResultKey.current !== 'string') return
        if (searchResultsUnavailable) {
            showSearchResult([], -1)
            return
        }
        const rows = getSearchRows()
        const index = rows.findIndex(row => row.dataset.searchResultKey === searchResultKey.current)
        if (index < 0) searchResultKey.current = null
        showSearchResult(rows, index)
    })

    const handleSearchKeyDown = (event: KeyboardEvent<HTMLElement>, focusedRow?: HTMLButtonElement) => {
        if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229
            || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Enter') return
        if (searchResultsUnavailable) return
        applyTypedText()

        // Use the same visible order and click behavior as the regular sidebar.
        const rows = getSearchRows(Boolean(focusedRow))
        if (rows.length === 0) return

        event.preventDefault()
        const index = rows.findIndex(row => row.dataset.searchResultKey === searchResultKey.current)
        if (event.key === 'Enter') {
            if (event.repeat) return
            enterResult.current = null
            if (focusedRow) {
                if (!rows.includes(focusedRow)) return
                const key = focusedRow.dataset.searchResultKey
                if (key) enterResult.current = { key, fromFocusedRow: true }
                return
            }
            // A vanished match must not silently activate a different result.
            if (index < 0 && searchResultKey.current !== undefined) return
            const key = rows[index < 0 ? 0 : index].dataset.searchResultKey
            if (key) enterResult.current = { key, fromFocusedRow: false }
            return
        }

        const next = event.key === 'ArrowDown'
            ? (index + 1) % rows.length
            : (index < 0 ? rows.length - 1 : (index + rows.length - 1) % rows.length)
        const row = rows[next]
        searchResultKey.current = row.dataset.searchResultKey ?? null
        showSearchResult(rows, next)
        row.scrollIntoView?.({ block: 'nearest' })
    }
    const handleSearchKeyUp = (event: KeyboardEvent<HTMLElement>) => {
        if (event.key !== 'Enter') return
        const result = enterResult.current
        enterResult.current = null
        if (!result || (!result.fromFocusedRow && searchResultKey.current === null) || event.defaultPrevented || event.nativeEvent.isComposing
            || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
        if (searchResultsUnavailable) return

        // Move focus only when Enter is released, after key repeats have stopped.
        event.preventDefault()
        const row = getSearchRows(result.fromFocusedRow).find(candidate => candidate.dataset.searchResultKey === result.key)
        const sessionId = row?.dataset.sessionId
        if (sessionId) {
            props.onSelect(sessionId, contentTargetMessageIdBySessionId.get(sessionId),
                contentSearchActive ? normalizedQuery : undefined)
        }
    }
    useTransientScrollbar(scrollContainerRef, 'left')
    const [pullState, setPullState] = useState<PullToRefreshState>('idle')
    const pullStateRef = useRef<PullToRefreshState>('idle')
    const [isRefreshing, setIsRefreshing] = useState(false)
    const isRefreshingRef = useRef(false)
    const refreshList = useEffectEvent(() => {
        const refreshes = [Promise.resolve(props.onRefresh())]
        if (showScratchlistOnly) refreshes.push(refetchScratchlistSessionIds())
        if (listView.onlineMachinesOnly && machineListState !== 'loading' && machineListState !== 'refreshing' && props.onRetryMachines) {
            void props.onRetryMachines()
        }
        return Promise.all(refreshes)
    })

    // Visual-only tick on the session-list scroll rail showing where the open
    // session sits in the whole list. `pointer-events: none` so it never
    // intercepts a click or drag meant for the native scrollbar beneath it —
    // deliberately non-interactive, with no hover explanation, after an
    // explanatory hover target kept surfacing new edge cases (scrollbar
    // click-through, overlay scrollbars, font-scale sizing, wheel-scroll
    // propagation) disproportionate to its value; the mark's position and
    // the existing row highlight carry the feature on their own. Hidden when
    // the row is filtered out or collapsed away so it never points somewhere
    // wrong.
    const [openSessionTickRatio, setOpenSessionTickRatio] = useState<number | null>(null)
    useEffect(() => {
        const container = scrollContainerRef.current
        if (!container || !selectedSessionId) {
            setOpenSessionTickRatio(null)
            return
        }

        let frame = 0
        let throttle: ReturnType<typeof setTimeout> | undefined
        let measuredAt = 0

        const measureTick = () => {
            cancelAnimationFrame(frame)
            frame = requestAnimationFrame(() => {
                measuredAt = Date.now()
                // `aria-current="page"` marks the open row; measure the whole
                // list item it belongs to, not just whichever node carries it.
                const marked = container.querySelector<HTMLElement>('[aria-current="page"]')
                const row = marked?.closest<HTMLElement>('.session-list-item') ?? marked
                const insideCollapsedPanel = row ? isSessionRowInsideCollapsedPanel(row) : false
                const rowFullyVisible = row
                    ? (() => {
                        const containerRect = container.getBoundingClientRect()
                        // `.sticky` only matches the pinned project-group headers in
                        // this container (see computeEffectiveViewportTop).
                        const stickyHeaderRects = Array.from(
                            container.querySelectorAll<HTMLElement>('.sticky')
                        ).map((el) => el.getBoundingClientRect())
                        const effectiveTop = computeEffectiveViewportTop(containerRect.top, stickyHeaderRects)
                        // The row element includes its own padding; a clipped
                        // pixel of padding at the viewport edge is invisible
                        // to the user but would still fail a whole-row check.
                        // The title is what the user actually reads, so that's
                        // what decides readability — the row's own bounds are
                        // still used below for the rail position.
                        const title = row.querySelector<HTMLElement>('[data-testid="session-row-title"]') ?? row
                        return isSessionRowFullyVisible(
                            { top: effectiveTop, bottom: containerRect.bottom },
                            title.getBoundingClientRect()
                        )
                    })()
                    : false
                const tickRatio = row && !insideCollapsedPanel
                    ? computeOpenSessionTickRatio({
                        scrollHeight: container.scrollHeight,
                        clientHeight: container.clientHeight,
                        ...measureOpenSessionTickContentOffset(container, row),
                    })
                    : null
                const visible = shouldShowOpenSessionTick({
                    selectedSessionId,
                    rowFound: Boolean(row),
                    insideCollapsedPanel,
                    rowFullyVisible,
                    tickRatio,
                })
                setOpenSessionTickRatio(visible ? tickRatio : null)
            })
        }

        // Sidebar churn is chatty — rows reorder as sessions update, badges and
        // spinners mount — and each measurement reads layout. The mark only has
        // to look right, not be frame-exact, so coalesce bursts to ~10/s. The
        // first measurement and the transition handler still run promptly.
        const updateTick = () => {
            if (throttle !== undefined) return
            throttle = setTimeout(() => {
                throttle = undefined
                measureTick()
            }, Math.max(0, TICK_RECOMPUTE_THROTTLE_MS - (Date.now() - measuredAt)))
        }

        measureTick()

        // Sections animate `grid-template-rows` for 250ms (see `.collapsible-panel`),
        // so the scroll container's own box never changes while a group above the
        // open row collapses — only the scrolled content grows or shrinks. Observe
        // the content element as well, and recompute once the transition lands, so
        // the tick settles on the final layout instead of an intermediate frame.
        // Observing the container also covers viewport resizes: the sidebar is
        // flex-sized, so a window resize changes its box (or rewraps the content).
        const content = container.firstElementChild
        const resizeObserver = typeof ResizeObserver !== 'undefined'
            ? new ResizeObserver(updateTick)
            : null
        resizeObserver?.observe(container)
        if (content instanceof HTMLElement) {
            resizeObserver?.observe(content)
        }
        const mutationObserver = typeof MutationObserver !== 'undefined'
            ? new MutationObserver(updateTick)
            : null
        mutationObserver?.observe(container, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['data-open'],
        })
        const handleTransitionEnd = (event: TransitionEvent) => {
            if (event.propertyName === 'grid-template-rows') measureTick()
        }
        container.addEventListener('transitionend', handleTransitionEnd)
        // Content-relative position doesn't change on scroll, but visibility
        // does — scrolling the open row into or out of view must re-run the
        // fully-visible check even when nothing else about the layout moved.
        container.addEventListener('scroll', updateTick, { passive: true })
        return () => {
            cancelAnimationFrame(frame)
            clearTimeout(throttle)
            resizeObserver?.disconnect()
            mutationObserver?.disconnect()
            container.removeEventListener('transitionend', handleTransitionEnd)
            container.removeEventListener('scroll', updateTick)
        }
    }, [selectedSessionId])

    useEffect(() => {
        const container = scrollContainerRef.current
        if (!container) return

        let pullStartY: number | null = null

        const updatePullState = (state: PullToRefreshState) => {
            if (pullStateRef.current === state) {
                return
            }
            pullStateRef.current = state
            setPullState(state)
        }

        const triggerRefresh = () => {
            if (isRefreshingRef.current) {
                return
            }
            isRefreshingRef.current = true
            setIsRefreshing(true)
            void refreshList().finally(() => {
                isRefreshingRef.current = false
                setIsRefreshing(false)
            })
        }

        const handleTouchStart = (event: TouchEvent) => {
            updatePullState('idle')
            pullStartY = container.scrollTop <= 0 && !isRefreshingRef.current
                ? event.touches[0]?.clientY ?? null
                : null
        }

        const handleTouchMove = (event: TouchEvent) => {
            if (pullStartY === null) {
                return
            }
            if (container.scrollTop > 0) {
                pullStartY = null
                updatePullState('idle')
                return
            }
            const currentY = event.touches[0]?.clientY
            if (currentY !== undefined) {
                updatePullState(getPullToRefreshState(currentY - pullStartY))
            }
        }

        const handleTouchEnd = () => {
            const shouldRefresh = pullStartY !== null
                && pullStateRef.current === 'ready'
                && container.scrollTop <= 0
            pullStartY = null
            updatePullState('idle')
            if (shouldRefresh) {
                triggerRefresh()
            }
        }

        const handleTouchCancel = () => {
            pullStartY = null
            updatePullState('idle')
        }

        container.addEventListener('touchstart', handleTouchStart, { passive: true })
        container.addEventListener('touchmove', handleTouchMove, { passive: true })
        container.addEventListener('touchend', handleTouchEnd, { passive: true })
        container.addEventListener('touchcancel', handleTouchCancel, { passive: true })
        return () => {
            container.removeEventListener('touchstart', handleTouchStart)
            container.removeEventListener('touchmove', handleTouchMove)
            container.removeEventListener('touchend', handleTouchEnd)
            container.removeEventListener('touchcancel', handleTouchCancel)
        }
    }, [])

    // #1717 off-viewport travel. Because the Blocked section keeps every
    // blocked row mounted at the top of the list, "make the row reachable"
    // only ever means expanding that section and dropping narrowing filters —
    // no directory-group expansion or preview-cap raising required.
    const jumpToNextBlocked = (viaKeyboard: boolean) => {
        if (blockedSessions.length === 0) return
        blockedJumpViaKeyboardRef.current = viaKeyboard
        const renderedIds = new Set(machineFilteredSessions.map((session) => session.id))
        // Pick the target BEFORE deciding to clear anything. Testing "is any
        // blocker hidden" threw away the operator's saved status/unread
        // preferences even when the row we are about to travel to is already
        // on screen — a filter they set is not ours to discard speculatively.
        const cursor = blockedJumpCursorRef.current % blockedSessions.length
        blockedJumpCursorRef.current = cursor + 1
        const blockedIds = blockedSessions.map((session) => session.id)
        const blockedIdSet = new Set(blockedIds)
        const visited = blockedJumpVisitedRef.current
        // Drop visited ids that stopped being blocked, so a cleared blocker
        // does not permanently shrink the pool later jumps can still reach.
        for (const id of visited) {
            if (!blockedIdSet.has(id)) visited.delete(id)
        }
        // A full lap: every counted blocker has already been visited this
        // cycle. Start a fresh one instead of starving the directional and
        // fallback picks of anything unvisited to choose.
        if (visited.size >= blockedIds.length) {
            visited.clear()
        }
        // The same snapshot the arrow is drawn from, so the click cannot
        // disagree with it — including blockers whose section has collapsed
        // and whose rows have left the DOM entirely.
        const { above, below } = measureOffscreenBlockers()
        // Cursor order, rotated to start where the last fallback left off, so
        // a direction-exhausted or filter-hidden blocker is still reached by
        // repeated clicks rather than being skipped forever.
        const fallbackOrder = [...blockedIds.slice(cursor), ...blockedIds.slice(0, cursor)]
        const targetId = chooseBlockedJumpTarget({
            // The arrow is a frame behind if the click has just brought the list up to date.
            direction: blockedJumpDirection(above.length, below.length),
            above,
            below,
            visited,
            fallbackOrder
        })
        const target = blockedSessions.find((session) => session.id === targetId)
            ?? blockedSessions[cursor]!
        visited.add(target.id)
        if (!renderedIds.has(target.id)) {
            // Reveal the target through transient state only. Writing
            // `listView` / `machineFilter` persists to local storage, so a
            // navigation action silently destroyed preferences the operator
            // had set — the pill's job is to take them to the row, not to
            // reset their list. Only the ephemeral lenses and the live search
            // box are dropped, and `revealBlockedSessionId` exempts this one
            // row from the rest.
            setSearchQuery('')
            setShowActiveOnly(false)
            setShowWorkingOnly(false)
            setShowScratchlistOnly(false)
            setRevealBlockedSessionId(target.id)
        }
        // Only a globally pinned target needs Pinned open. Expand the fold
        // that will apply after any transient filters above have cleared.
        setBlockedSectionCollapsed(false)
        setFilterBlockedSectionCollapsed(false)
        if (target.globalPinned) {
            const keepsPinnedFilter = renderedIds.has(target.id)
                ? pinnedFiltering
                : pinnedFilterAfterJump
            if (keepsPinnedFilter) {
                setFoldedPinnedIds(null)
            } else {
                setPinnedSectionCollapsed(false)
            }
        }
        setPendingBlockedScrollId(target.id)
    }

    useEffect(() => {
        if (!pendingBlockedScrollId) return
        const container = scrollContainerRef.current
        const row = container?.querySelector<HTMLElement>(
            `[data-session-id="${CSS.escape(pendingBlockedScrollId)}"]`
        )
        if (!row) {
            // Usually "not mounted yet": clearing a filter or expanding the
            // section re-renders and this effect runs again with the row in
            // place. If the session stopped being blocked meanwhile, drop the
            // request so it cannot wedge later jumps.
            if (!blockedSessions.some((session) => session.id === pendingBlockedScrollId)) {
                setPendingBlockedScrollId(null)
            }
            return
        }
        row.scrollIntoView({ block: 'center', behavior: 'smooth' })
        if (blockedJumpViaKeyboardRef.current) {
            row.focus({ preventScroll: true })
            blockedJumpViaKeyboardRef.current = false
        }
        setFlashBlockedSessionId(pendingBlockedScrollId)
        setPendingBlockedScrollId(null)
        // The exemption is NOT dropped here. Releasing it the moment the
        // smooth scroll starts unmounts the row mid-travel, so the operator
        // arrives at nothing. It is released when the flash ends, which is
        // long enough to see and act on the row.
    }, [pendingBlockedScrollId, blockedSessions, blockedSectionSessions, blockedSectionCollapsed, machineFilteredSessions])

    useEffect(() => {
        if (!flashBlockedSessionId) return
        const timer = setTimeout(() => {
            // Releasing the exemption while a keyboard-focused control is
            // still inside the revealed row unmounts it out from under the
            // operator's next keystroke (#1717 cold-review round 27) — hand
            // off to the dedicated focus-hold effect below instead of
            // releasing directly. That effect runs on its OWN dependency
            // (`focusHoldSessionId`), not on `flashBlockedSessionId` — doing
            // the handoff here, in THIS effect, and tearing the listener
            // down again the moment `flashBlockedSessionId` clears (which
            // this very callback is about to do) would undo the handoff on
            // the same render it happened.
            // Not `row?.contains(document.activeElement)`: the row's action
            // menu renders as a SIBLING of the row button, not a descendant
            // (it needs `position: fixed` to escape the row's own overflow
            // clipping), so opening it moves focus to an element the row
            // never contained in the first place. Matching on the shared
            // `data-session-id` from the focused element UPWARD catches
            // both the row and its own open menu, whichever one focus is
            // actually in (#1717 cold-review round 36).
            const activeSessionId = document.activeElement instanceof Element
                ? document.activeElement.closest('[data-session-id]')?.getAttribute('data-session-id')
                : null
            if (activeSessionId === flashBlockedSessionId) {
                focusHeldAfterFlashRef.current = true
                setFocusHoldSessionId(flashBlockedSessionId)
                setFlashBlockedSessionId(null)
                return
            }
            setFlashBlockedSessionId(null)
            // Only drop the exemption if no dialog is open against that row.
            // Expiring it underneath an open Mark-unblocked dialog unmounted
            // the row mid-entry and took the dialog with it. The effect above
            // releases it once that dialog closes.
            if (blockedDialogSessionId === null) {
                setRevealBlockedSessionId(null)
            }
        }, 2000)
        return () => clearTimeout(timer)
    }, [flashBlockedSessionId, blockedDialogSessionId])

    useEffect(() => {
        if (!focusHoldSessionId) return
        const container = scrollContainerRef.current
        const row = container?.querySelector<HTMLElement>(
            `[data-session-id="${CSS.escape(focusHoldSessionId)}"]`
        )
        if (!row) {
            focusHeldAfterFlashRef.current = false
            setFocusHoldSessionId(null)
            return
        }
        const release = () => {
            focusHeldAfterFlashRef.current = false
            setFocusHoldSessionId(null)
            if (blockedDialogSessionId === null) {
                setRevealBlockedSessionId(null)
            }
        }
        // Listening on `row` itself would miss every focus change inside
        // the row's own action menu: the menu is a SIBLING of the row
        // button in the DOM, not a descendant, so a `focusout` originating
        // inside it never bubbles through `row` at all — it never reaches
        // a listener attached there, regardless of containment logic
        // (#1717 cold-review round 36). Listening on the scroll container
        // sees every focus change in the list; matching the new target's
        // own `data-session-id` is what scopes the check back down to
        // this one row and its own menu, whichever one focus is moving
        // into or out of.
        const handleFocusOut = (event: FocusEvent) => {
            const nextSessionId = event.relatedTarget instanceof Element
                ? event.relatedTarget.closest('[data-session-id]')?.getAttribute('data-session-id')
                : null
            if (nextSessionId === focusHoldSessionId) return
            release()
        }
        container?.addEventListener('focusout', handleFocusOut)
        return () => container?.removeEventListener('focusout', handleFocusOut)
    }, [focusHoldSessionId, blockedDialogSessionId])

    // Direction hint for the pill: which way the operator would have to scroll
    // to reach blocked rows that are not currently on screen.
    // Built once, from state plus live rects, so the arrow and the jump target
    // can never disagree about which blockers are off-screen (#1717).
    const measureOffscreenBlockers = useCallback(() => {
        const container = scrollContainerRef.current
        if (!container) return { above: [] as string[], below: [] as string[] }
        const bounds = container.getBoundingClientRect()
        const mounted = Array.from(
            container.querySelectorAll<HTMLElement>('[data-session-blocked]')
        ).flatMap((row) => {
            const id = row.getAttribute('data-session-id')
            if (!id) return []
            const rect = row.getBoundingClientRect()
            const panel = row.closest('.collapsible-panel')
            return [{
                id,
                top: rect.top,
                bottom: rect.bottom,
                height: rect.height,
                // A collapse is a transition: during it the rows are still
                // mounted at full size, so a height check would read them as
                // visible. Afterwards they are gone entirely, which is why the
                // section lists below exist.
                collapsed: panel !== null && !panel.hasAttribute('data-open')
            }]
        })
        const headerRect = (testid: string) => container
            .querySelector<HTMLElement>(`[data-testid="${testid}"]`)
            ?.getBoundingClientRect() ?? null
        return collectOffscreenBlockers({
            bounds,
            mounted,
            collapsedSections: [
                {
                    ids: blockedSectionCollapsedNow
                        ? blockedSectionSessions.map((session) => session.id)
                        : [],
                    headerRect: headerRect('blocked-section')
                },
                {
                    ids: pinnedSectionOpen ? [] : pinnedBlockedIds,
                    headerRect: headerRect('pinned-section')
                }
            ]
        })
    }, [blockedSectionCollapsedNow, blockedSectionSessions, pinnedSectionOpen, pinnedBlockedIds])
    useEffect(() => {
        const container = scrollContainerRef.current
        if (!container || blockedCount === 0) {
            // Functional + bail-out. A fresh `{above:0,below:0}` here would be a
            // new identity every run, and this effect's deps churn on each
            // render (the `machineLabelsById = {}` prop default cascades
            // through the filter memos) — so an unconditional set becomes an
            // infinite render loop.
            setBlockedOffscreen((previous) => (
                previous.above === 0 && previous.below === 0
                    ? previous
                    : { above: 0, below: 0 }
            ))
            return
        }
        let frame = 0
        const measure = () => {
            frame = 0
            const { above, below } = measureOffscreenBlockers()
            // Bail when nothing moved: this runs every scroll frame, and a
            // fresh object each time would re-render every row in the list.
            setBlockedOffscreen((previous) => (
                previous.above === above.length && previous.below === below.length
                    ? previous
                    : { above: above.length, below: below.length }
            ))
        }
        const schedule = () => {
            if (!frame) frame = requestAnimationFrame(measure)
        }
        schedule()
        container.addEventListener('scroll', schedule, { passive: true })
        window.addEventListener('resize', schedule)
        // Collapsing a section with the viewport stationary fires neither
        // event, and the measurement taken on the click still sees the rows
        // mounted — `CollapsiblePanel` removes them only after its 250ms
        // transition. The arrow could therefore keep pointing at rows that no
        // longer exist until some unrelated update happened to remeasure.
        // Observing the content box catches the transition settling, whatever
        // its duration, and covers Pinned and Blocked alike.
        const observer = typeof ResizeObserver === 'undefined'
            ? null
            : new ResizeObserver(schedule)
        if (observer) {
            observer.observe(container)
            for (const child of Array.from(container.children)) observer.observe(child)
        }
        return () => {
            if (frame) cancelAnimationFrame(frame)
            observer?.disconnect()
            container.removeEventListener('scroll', schedule)
            window.removeEventListener('resize', schedule)
        }
    }, [measureOffscreenBlockers, machineFilteredSessions])

    const blockedDirection = blockedJumpDirection(blockedOffscreen.above, blockedOffscreen.below)

    const list = (
        <div
            ref={sessionListRef}
            className="flex min-h-0 w-full flex-1 flex-col"
            // The focus must not move to a session that disappears once the list catches up.
            onKeyDownCapture={(event) => {
                if (event.key === 'Tab') applyTypedText()
            }}
        >
            {deleteTarget && <SidebarDeleteDialog key={deleteTarget.id} session={deleteTarget} api={api} onClose={() => setDeleteTarget(null)} />}
            <div className="session-list-scrollbar-offset mx-auto w-full max-w-content shrink-0">
            {showHeaderRow ? (
                // One toolbar row always. Never flex-wrap: wrapping burned a whole
                // line on Quest when the icon slab did not fit beside search
                // (tiann/hapi#2039). Secondary chrome sheds via container query
                // instead of taking a second row.
                <div
                    ref={headerRowRef}
                    data-testid="session-list-header-row"
                    // Focusable only programmatically: the last resort when a
                    // dialog closes and neither its row nor the jump pill is
                    // still mounted, so focus never falls to the document body.
                    tabIndex={-1}
                    className={cn('@container flex min-w-0 w-full flex-nowrap items-center gap-1 px-2 py-1 outline-none', searchDialogOpen && 'pr-12')}
                    // Collapse on departure from the ROW, not from the search
                    // container (#1717). The blocked controls are siblings of
                    // that container, so once it stops collapsing on focus
                    // moving INTO them, nothing was left to notice focus
                    // leaving them again: tabbing search -> controls -> list
                    // left the bar expanded and the normal toolbar hidden with
                    // focus already gone from both. This is their common
                    // ancestor, and with the search expanded it holds exactly
                    // those two. `SessionListSearch` keeps its own handler for
                    // the standalone usage that has no row around it.
                    onBlur={(event) => {
                        if (!searchExpanded || searchDialogOpen || props.keepSearchExpanded) return
                        const related = event.relatedTarget as Element | null
                        if (related?.closest('[data-fue-callout]')) return
                        if (event.currentTarget.contains(related as Node | null)) return
                        setSearchExpanded(false)
                    }}
                >
                    {showSearch ? (
                        <SessionSearchField
                            searchRef={setSearchNode}
                            latestSearch={latestSearch}
                            onChange={setSearchQuery}
                            onCatchUp={applyTypedText}
                            expanded={searchExpanded}
                            onExpandedChange={setSearchExpanded}
                            keepExpandedOnBlur={props.keepSearchExpanded}
                            hideScopeTip={searchDialogOpen}
                            onSearchKeyDown={searchDialogOpen ? handleSearchKeyDown : undefined}
                            onSearchKeyUp={searchDialogOpen ? handleSearchKeyUp : undefined}
                            customStart={customStart}
                            customEnd={customEnd}
                            sessionActivityDates={sessionActivityDates}
                            onDateRangeChange={(start, end) => {
                                setCustomStart(start)
                                setCustomEnd(end)
                            }}
                            showDateFilter={false}
                            searchMode={searchMode}
                            onSearchModeChange={setSearchMode}
                            searchMatchMode={searchMatchMode}
                            onSearchMatchModeChange={setSearchMatchMode}
                            chromeMinPx={searchQuery.length > 0 ? searchChromePx : 0}
                            maxWidthPx={searchQuery.length > 0 ? searchMaxPx : 0}
                        />
                    ) : null}
                    {/* The actions row unmounts while the search field is
                        expanded, and it carries the blocked controls — so an
                        operator typing a query that hides the blocked rows lost
                        both the off-screen cue and the jump control until they
                        left the field, and an arrival pulse could expire unseen.
                        A compact cluster keeps both reachable. No
                        `blockedControlsRef` here: that measurement feeds the
                        shed budget of the row that is not currently rendered. */}
                    {showSearch && searchExpanded && (blockedCount > 0 || showBlockedOnly) ? (
                        <div
                            data-testid="blocked-search-controls"
                            // Claims the search field's focus boundary, so its
                            // blur handler does not collapse the bar (and
                            // unmount these buttons) when focus lands here.
                            data-search-focus-boundary=""
                            className="flex shrink-0 items-center gap-1"
                        >
                            {blockedCount > 0 ? (
                                <BlockedJumpPill
                                    count={blockedCount}
                                    direction={blockedDirection}
                                    alerting={blockedAlerting}
                                    onBeforeJump={applyTypedText}
                                    onJump={jumpToNextBlocked}
                                />
                            ) : null}
                            <BlockedSearchLensToggle
                                active={showBlockedOnly}
                                onToggle={() => setShowBlockedOnly(!showBlockedOnly)}
                            />
                        </div>
                    ) : null}
                    {!(showSearch && searchExpanded) ? (
                        <div
                            ref={setHeaderActionsNode}
                            data-testid="session-list-header-actions"
                            // flex-1 min-w-0: the box is the row's leftover after search
                            // chrome, not the width of whatever icons are already
                            // showing. shrink-0 made that leftover follow the
                            // cluster and search overlapped (#2040).
                            className="relative flex min-w-0 flex-1 flex-nowrap items-center gap-1"
                        >
                            {(() => {
                                // Shed one control at a time, highest keep first.
                                // Do not ml-auto a lone ⋯ across empty space, and do
                                // not fold the whole row at a single width gate (#2039).
                                // The blocked pill + lens sit in this row but are not
                                // shed-able slots, so their width has to come off the
                                // budget too or the shedder over-fills the row.
                                const blockedAndGap = toolbarChrome.blockedPx > 0
                                    ? toolbarChrome.blockedPx + toolbarChrome.gapPx
                                    : 0
                                // Prefer the flex allocation. It tracks the row, not the
                                // icons already on it. If they all fit, More is empty.
                                const allocated = headerActionsRef.current?.clientWidth ?? 0
                                const gutter = allocated > 0
                                    ? allocated
                                    : headerRowWidth > 0
                                        ? headerRowWidth
                                        : 0
                                const budget = gutter > 0
                                    ? Math.max(0, gutter - blockedAndGap)
                                    : toolbarActionBudget(0, searchQuery.length > 0)
                                const slotWidth = (id: string, fallback: number) => {
                                    const measured = toolbarSlotWidths[id] ?? 0
                                    return measured > 0 ? measured : fallback
                                }
                                const definedSlots: Array<ToolbarShedSlot & { node: ReactNode }> = []
                                definedSlots.push({
                                    id: 'view',
                                    keep: 5,
                                    widthPx: slotWidth('view', TOOLBAR_ICON_PX),
                                    node: (
                                        <SessionListViewMenu
                                            view={listView}
                                            onChange={setListView}
                                            onReset={() => {
                                                setListView(DEFAULT_SESSION_LIST_VIEW)
                                                setShowScratchlistOnly(false)
                                                setShowActiveOnly(false)
                                                setShowWorkingOnly(false)
                                                setShowBlockedOnly(false)
                                                setCustomStart('')
                                                setCustomEnd('')
                                                setMachineFilter(null)
                                            }}
                                            scratchlistOnly={showScratchlistOnly}
                                            onScratchlistChange={setShowScratchlistOnly}
                                            activeOnly={showActiveOnly}
                                            onActiveChange={setShowActiveOnly}
                                            workingOnly={showWorkingOnly}
                                            onWorkingChange={setShowWorkingOnly}
                                            blockedOnly={showBlockedOnly}
                                            onBlockedChange={setShowBlockedOnly}
                                            customStart={customStart}
                                            customEnd={customEnd}
                                            sessionActivityDates={sessionActivityDates}
                                            onDateRangeChange={(start, end) => {
                                                setCustomStart(start)
                                                setCustomEnd(end)
                                            }}
                                            datePickerCenterRef={sessionListRef}
                                            machines={showMachineFilterBar ? machineFilterItems : undefined}
                                            machineFilter={activeMachineFilter}
                                            onMachineChange={setMachineFilter}
                                            totalCount={allSessions.length}
                                        />
                                    )
                                })

                                if (renderHeader) {
                                    definedSlots.push({
                                        id: 'new',
                                        keep: 4,
                                        widthPx: slotWidth('new', TOOLBAR_ICON_PX),
                                        node: (
                                            <button
                                                type="button"
                                                onClick={props.onNewSession}
                                                className="session-list-new-button flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--app-link)] transition-colors"
                                                title={t('sessions.new')}
                                            >
                                                <PlusIcon className="h-5 w-5" />
                                            </button>
                                        )
                                    })
                                }
                                for (const extra of props.toolbarExtras ?? []) {
                                    definedSlots.push({
                                        id: extra.id,
                                        keep: extra.keep,
                                        widthPx: slotWidth(extra.id, extra.widthPx ?? TOOLBAR_ICON_PX),
                                        node: extra.node
                                    })
                                }
                                if (props.headerActions) {
                                    definedSlots.push({
                                        id: 'header-actions',
                                        keep: 6,
                                        widthPx: slotWidth('header-actions', TOOLBAR_ICON_PX),
                                        node: props.headerActions
                                    })
                                }
                                // Conditional, so it goes last: appearing or clearing
                                // it never shifts the controls before it.
                                if (unreadSessionCount > 0) {
                                    definedSlots.push({
                                        id: 'mark-all',
                                        keep: 7,
                                        widthPx: slotWidth('mark-all', TOOLBAR_ICON_PX),
                                        node: (
                                            <button
                                                type="button"
                                                onClick={() => setMarkAllReadOpen(true)}
                                                title={t('sessions.markAllRead.button', { count: unreadSessionCount })}
                                                aria-label={t('sessions.markAllRead.button', { count: unreadSessionCount })}
                                                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-[var(--app-hint)] transition-colors hover:bg-[var(--app-subtle-bg)] hover:text-[var(--app-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"
                                            >
                                                <MarkAllReadIcon className="h-5 w-5" />
                                            </button>
                                        )
                                    })
                                }
                                const { visibleIds, overflowIds } = shedToolbarSlots(definedSlots, budget, {
                                    morePx: toolbarChrome.morePx,
                                    gapPx: toolbarChrome.gapPx
                                })
                                const byId = new Map(definedSlots.map((slot) => [slot.id, slot]))
                                const visible = visibleIds.map((id) => byId.get(id)).filter((slot) => slot != null)
                                const overflow = overflowIds.map((id) => byId.get(id)).filter((slot) => slot != null)
                                return (
                                    <>
                                        <div
                                            ref={toolbarMeasureRef}
                                            aria-hidden
                                            inert
                                            className="pointer-events-none absolute left-0 top-0 -z-10 flex h-0 w-max gap-1 overflow-hidden opacity-0"
                                        >
                                            {definedSlots.map((slot) => (
                                                <span key={slot.id} data-measure-id={slot.id} className="inline-flex shrink-0">
                                                    {slot.node}
                                                </span>
                                            ))}
                                            <span data-measure-id="__more" className="inline-flex h-9 w-9 shrink-0" />
                                        </div>
                                        {/* One measured box so `blockedPx` can be subtracted from
                                            the shed budget below. These controls live in the
                                            actions row but outside `definedSlots`, so without
                                            reserving their width the shedder keeps icons inline
                                            that no longer fit and the row overflows (#2039). */}
                                        {blockedCount > 0 ? (
                                            <div
                                                ref={blockedControlsRef}
                                                data-testid="blocked-toolbar-controls"
                                                className="flex shrink-0 items-center gap-1"
                                            >
                                                <BlockedJumpPill
                                                    count={blockedCount}
                                                    direction={blockedDirection}
                                                    alerting={blockedAlerting}
                                                    onBeforeJump={applyTypedText}
                                                    onJump={jumpToNextBlocked}
                                                />
                                            </div>
                                        ) : null}
                                        {visible.map((slot) => (
                                            <span key={slot.id} data-testid={`session-toolbar-slot-${slot.id}`} className="contents">
                                                {slot.node}
                                            </span>
                                        ))}
                                        {overflow.length > 0 ? (
                                            <SessionListHeaderOverflow>
                                                {overflow.map((slot) => (
                                                    <span key={slot.id} data-testid={`session-toolbar-slot-${slot.id}`} className="contents">
                                                        {slot.node}
                                                    </span>
                                                ))}
                                            </SessionListHeaderOverflow>
                                        ) : null}
                                    </>
                                )
                            })()}
                        </div>
                    ) : null}
                </div>
            ) : null}

            {showMachineFilterBar ? (
                <MachineFilterBar
                    machines={machineFilterItems}
                    totalCount={allSessions.length}
                    value={activeMachineFilter}
                    onChange={setMachineFilter}
                    showOnSmallScreens={searchDialogOpen}
                />
            ) : singleMachineItem ? (
                <MachineSummaryRow machine={singleMachineItem} />
            ) : null}
            <ReopenStatus />
            </div>

            <div className="relative flex min-h-0 flex-1 flex-col">
            {isRefreshing || pullState !== 'idle' || props.isLoading ? (
                <div
                    role="status"
                    aria-live="polite"
                    className="pointer-events-none absolute left-1/2 top-3 z-20 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-[var(--app-border)] bg-[var(--app-bg)]/90 px-2.5 py-1 text-xs text-[var(--app-hint)] shadow-sm backdrop-blur"
                >
                    {isRefreshing || props.isLoading
                        ? <Spinner size="sm" label={null} className="text-current" />
                        : <PullRefreshIcon rotation={getPullRefreshIndicatorRotation(pullState)} />}
                    <span>
                        {isRefreshing
                            ? t('sessions.refresh.refreshing')
                            : props.isLoading
                                ? t('misc.loading')
                                : pullState === 'ready'
                                    ? t('sessions.refresh.release')
                                    : t('sessions.refresh.pull')}
                    </span>
                </div>
            ) : null}
            <div
                ref={scrollContainerRef}
                className="app-scroll-y session-list-scrollbar-left scrollbar-auto-hide min-h-0 flex-1"
                onClickCapture={applyTypedTextBeforeFold}
                // A click opens the session it points at, but the focus can still be on one that the typed text hides.
                onKeyDownCapture={(event) => {
                    if (event.key === 'Enter' || event.key === ' ') applyTypedText()
                }}
            >
            <QuickUnpinFocusContext.Provider value={quickUnpinFocusRef}>
            <BlockedDialogHoldContext.Provider value={holdBlockedDialog}>
            <UnblockDialogRequestContext.Provider value={requestUnblockDialog}>
            <BlockedDialogOpenContext.Provider value={blockedDialogSessionId}>
            <SessionListScrollAnchor sessions={props.sessions} className="mx-auto flex w-full max-w-content flex-col gap-1 pl-1.5 pr-2 pb-2">
                {props.sessions.length === 0 && !props.isLoading ? (
                    <SessionsEmptyState
                        onNewSession={props.onNewSession}
                        onBrowse={props.onBrowse}
                    />
                ) : null}

                {props.sessions.length > 0 && isScratchlistStatusLoading && showScratchlistOnly ? (
                    <div role="status" className="px-4 py-8 text-center text-sm text-[var(--app-hint)]">
                        {t('sessions.filter.loading')}
                    </div>
                ) : null}

                {props.sessions.length > 0 && scratchlistStatusError && showScratchlistOnly ? (
                    <SessionFilterError message={t('sessions.filter.error')} onRetry={refetchScratchlistSessionIds} />
                ) : null}

                {props.sessions.length > 0 && contentSearchLoading ? (
                    <div className="px-4 py-8 text-center text-sm text-[var(--app-hint)]">
                        {t('sessions.search.content.loading')}
                    </div>
                ) : null}

                {props.sessions.length > 0 && contentSearchError ? (
                    <div className="px-4 py-8 text-center text-sm text-[var(--app-hint)]">
                        {t('sessions.search.content.error')}
                    </div>
                ) : null}

                {props.sessions.length > 0 && contentSearchHasIncompleteResults ? (
                    <div
                        role="status"
                        aria-live="polite"
                        className="mx-2 my-1 flex items-start gap-1.5 rounded-md border border-[var(--app-border)] bg-[var(--app-subtle-bg)] px-2.5 py-2 text-xs text-[var(--app-hint)]"
                    >
                        <InfoIcon className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                        <span>
                            {contentSearchResponse?.results.length
                                ? t('sessions.search.content.incomplete')
                                : t('sessions.search.content.noResultsIncomplete')}
                        </span>
                    </div>
                ) : null}

                {props.sessions.length > 0 && showMachineLoading ? (
                    <div role="status" className={cn('px-4 text-center text-sm text-[var(--app-hint)]', hasSessionRows ? 'py-2' : 'py-8')}>
                        {t('loading.machines')}
                    </div>
                ) : null}
                {props.sessions.length > 0 && (machineListState === 'error' || machineListState === 'stale') ? (
                    <SessionFilterError
                        message={t(machineListState === 'stale' ? 'sessions.filter.machinesStale' : 'sessions.filter.machinesError')}
                        onRetry={props.onRetryMachines}
                        compact={machineListState === 'stale'}
                    />
                ) : null}
                {props.sessions.length > 0 && machineListState === 'ready' && !hasSessionRows && !contentSearchLoading && !contentSearchError && !contentSearchHasIncompleteResults && !isScratchlistStatusLoading && !scratchlistStatusError && (isFiltering || activeMachineFilter !== null || listView.status !== 'all' || listView.unreadOnly || listView.onlineMachinesOnly || showBlockedOnly) ? (
                    <div className="px-4 py-8 text-center text-sm text-[var(--app-hint)]">
                        {contentSearchActive
                            ? contentSearchReady
                                ? contentSearchResponse?.hasPotentiallyIncompleteResults
                                    ? t('sessions.search.content.noResultsIncomplete')
                                    : t('sessions.search.content.noResults')
                                : t('sessions.search.content.minQuery')
                            : t('sessions.search.noResults')}
                    </div>
                ) : null}

                {globalPinnedSessions.length > 0 ? (
                    <div key="pinned-section" data-testid="pinned-section">
                        <div
                            className="group/pinned flex min-w-0 w-full select-none cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1.5 transition-colors hover:bg-[var(--app-secondary-bg)]"
                            role="button"
                            tabIndex={0}
                            aria-expanded={pinnedSectionOpen}
                            onClick={togglePinnedSection}
                            onKeyDown={(event) => {
                                if (event.key === 'Enter' || event.key === ' ') {
                                    event.preventDefault()
                                    togglePinnedSection()
                                }
                            }}
                            title={t('sessions.pinnedSection')}
                        >
                            <ChevronIcon className="h-3 w-3 shrink-0 text-[var(--app-hint)]/70" collapsed={!pinnedSectionOpen} />
                            <PinnedSectionIcon className="h-3.5 w-3.5 shrink-0 text-[var(--app-hint)]" />
                            <span className="min-w-0 flex-1 truncate text-xs font-semibold text-[var(--app-fg)]">
                                {t('sessions.pinnedSection')}
                            </span>
                            <span className="shrink-0 text-[11px] tabular-nums text-[var(--app-hint)]/80">
                                {globalPinnedSessions.length}
                            </span>
                        </div>
                        <CollapsiblePanel open={pinnedSectionOpen}>
                                <div className="flex flex-col gap-0.5 py-1" inert={!pinnedSectionOpen}>
                                    {globalPinnedSessions.map((s) => (
                                        <Fragment key={s.id}>
                                        <SessionItem
                                            onRequestDelete={setDeleteTarget}
                                            session={s}
                                            onSelect={props.onSelect}
                                            getSelectedSessionId={getSelectedSessionId}
                                            showPath={false}
                                            api={api}
                                            features={features}
                                            prNowMs={prNowMs}
                                            titleSuggestionAvailable={titleSuggestionAvailable}
                                            selected={s.id === selectedSessionId}
                                            showDetailedStatus={showDetailedStatus}
                                            inRunningSection
                                            projectLabel={getSessionProjectLabel(getSessionProjectPath(s.metadata) ?? 'Other')}
                                            machineLabel={showMachineFilterBar && activeMachineFilter === null
                                                ? resolveMachineLabel(s.metadata?.machineId ?? null)
                                                : undefined}
                                            contentSnippet={contentSnippetBySessionId.get(s.id)}
                                            contentSearchTruncated={contentSearchTruncatedBySessionId.has(s.id)}
                                            targetMessageId={contentTargetMessageIdBySessionId.get(s.id)}
                                            targetMessageQuery={contentSearchActive ? normalizedQuery : undefined}
                                            lastSeenVersion={lastSeenVersion}
                                            flashHighlight={s.id === flashBlockedSessionId}
                                            showStoppedTime={stoppedTimeShown}
                                            {...getGroupRowProps(s)}
                                            quickUnpinPending={quickUnpinPendingIds.has(s.id)}
                                            reopening={reopeningIds.has(s.id)}
                                            quickArchivePending={quickArchivePendingIds.has(s.id)}
                                        />
                                        {renderGroupMembers(s)}
                                        </Fragment>
                                    ))}
                                </div>
                        </CollapsiblePanel>
                    </div>
                ) : null}

                {blockedSectionSessions.length > 0 ? (
                    <div key="blocked-section" data-testid="blocked-section">
                        <div
                            className="group/blocked flex min-w-0 w-full select-none cursor-pointer items-center gap-2 rounded-lg py-1.5 pl-2 pr-2 transition-colors hover:bg-[var(--app-secondary-bg)]"
                            role="button"
                            tabIndex={0}
                            aria-expanded={!blockedSectionCollapsedNow}
                            onClick={() => {
                                if (isFiltering) setFilterBlockedSectionCollapsed((value) => !value)
                                else setBlockedSectionCollapsed((value) => !value)
                            }}
                            onKeyDown={(event) => {
                                if (event.key === 'Enter' || event.key === ' ') {
                                    event.preventDefault()
                                    if (isFiltering) setFilterBlockedSectionCollapsed((value) => !value)
                                    else setBlockedSectionCollapsed((value) => !value)
                                }
                            }}
                            title={t('sessions.blockedSection')}
                        >
                            <ChevronIcon className="h-3.5 w-3.5 text-[var(--app-hint)] shrink-0" collapsed={blockedSectionCollapsedNow} />
                            <span className="inline-flex min-w-0 items-center gap-1 text-[var(--app-badge-warning-text)]">
                                <BlockedFlagIcon className="h-3.5 w-3.5 shrink-0" />
                                <span className="min-w-0 truncate text-sm font-medium">
                                    {t('sessions.blockedSection')}
                                </span>
                            </span>
                            <span className="min-w-0 flex-1" aria-hidden="true" />
                            <span className="shrink-0 text-[11px] tabular-nums text-[var(--app-hint)]">
                                ({blockedSectionSessions.length})
                            </span>
                        </div>
                        {/* CollapsiblePanel unmounts its children once the close
                            transition settles. The raw panel markup kept the row
                            buttons mounted and focusable, so a keyboard user tabbing
                            out of a collapsed header landed on invisible rows — one
                            dead tab stop per blocker. */}
                        <CollapsiblePanel open={!blockedSectionCollapsedNow}>
                                <div className="flex flex-col gap-0.5 ml-3 pl-1 py-1">
                                    {blockedSectionSessions.map((s) => (
                                        <Fragment key={s.id}>
                                        <SessionItem
                                            session={s}
                                            onSelect={props.onSelect}
                                            getSelectedSessionId={getSelectedSessionId}
                                            showPath={false}
                                            api={api}
                                            features={features}
                                            prNowMs={prNowMs}
                                            titleSuggestionAvailable={titleSuggestionAvailable}
                                            selected={s.id === selectedSessionId}
                                            showDetailedStatus={showDetailedStatus}
                                            inRunningSection
                                            projectLabel={getSessionProjectLabel(s.metadata?.worktree?.basePath ?? s.metadata?.path ?? 'Other')}
                                            machineLabel={resolveMachineLabel(s.metadata?.machineId ?? null)}
                                            lastSeenVersion={lastSeenVersion}
                                            flashHighlight={s.id === flashBlockedSessionId}
                                            // Blocked rows float out of their directory group during
                                            // a content search too, so they need the same search
                                            // payload as every other path — without it the match
                                            // preview disappears and the click opens the
                                            // conversation instead of the matching message.
                                            contentSnippet={contentSnippetBySessionId.get(s.id)}
                                            contentSearchTruncated={contentSearchTruncatedBySessionId.has(s.id)}
                                            targetMessageId={contentTargetMessageIdBySessionId.get(s.id)}
                                            targetMessageQuery={contentSearchActive ? normalizedQuery : undefined}
                                            onRequestDelete={setDeleteTarget}
                                            showStoppedTime={stoppedTimeShown}
                                            {...getGroupRowProps(s)}
                                            quickUnpinPending={quickUnpinPendingIds.has(s.id)}
                                            reopening={reopeningIds.has(s.id)}
                                            quickArchivePending={quickArchivePendingIds.has(s.id)}
                                        />
                                        {renderGroupMembers(s)}
                                        </Fragment>
                                    ))}
                                </div>
                        </CollapsiblePanel>
                    </div>
                ) : null}

                {renderPinnedSection({
                    sectionKey: 'running-section',
                    titleKey: 'sessions.runningSection',
                    collapsed: runningSectionCollapsedNow,
                    onToggle: () => {
                        if (isFiltering) setFilterRunningSectionCollapsed((value) => !value)
                        else setRunningSectionCollapsed((value) => !value)
                    },
                    pulse: true,
                    count: runningSessionTotal,
                    bucketKeys: ['jobs', 'working', 'pending'],
                })}
                {groups.map(renderDirectoryGroup)}
                {actionOnlyGroups.map(renderActionOnlyGroupHeader)}
            </SessionListScrollAnchor>
            {unblockTarget ? (
                <UnblockDialogHost
                    target={unblockTarget}
                    api={props.api}
                    scrollContainer={scrollContainerRef}
                    onClose={closeUnblockDialog}
                />
            ) : null}
            </BlockedDialogOpenContext.Provider>
            </UnblockDialogRequestContext.Provider>
            </BlockedDialogHoldContext.Provider>
            </QuickUnpinFocusContext.Provider>
            </div>
            {openSessionTickRatio != null ? (
                <span
                    className="session-list-open-tick"
                    style={{ top: `${openSessionTickRatio * 100}%` }}
                    aria-hidden="true"
                />
            ) : null}
            </div>
            <ConfirmDialog
                isOpen={markAllReadOpen}
                onClose={() => setMarkAllReadOpen(false)}
                title={t('sessions.markAllRead.title')}
                description={t('sessions.markAllRead.description', { count: unreadSessionCount })}
                confirmLabel={t('sessions.markAllRead.confirm')}
                confirmingLabel={t('sessions.markAllRead.confirming')}
                onConfirm={async () => {
                    markAllSessionsSeen(readableSessions)
                }}
                isPending={false}
                centerTitle
                destructive
            />
        </div>
    )

    const dialog = props.searchDialog
    if (!dialog) return list
    return (
        <Dialog open onOpenChange={(open) => { if (!open) dialog.onClose() }}>
            <DialogContent
                ref={searchDialogRef}
                data-session-search-dialog
                className="flex h-[min(32rem,80dvh)] max-w-2xl flex-col p-1"
                // Row menus are fixed to viewport coordinates even inside the dialog.
                style={{ inset: 0, margin: 'auto', transform: 'none', translate: 'none' }}
                aria-describedby={undefined}
                onOpenAutoFocus={(event) => {
                    const input = searchDialogRef.current?.querySelector<HTMLInputElement>('input[type="search"]')
                    if (!input) return
                    event.preventDefault()
                    input.focus()
                }}
                onKeyDownCapture={(event) => {
                    const target = event.target
                    if (event.key === 'Enter' && target instanceof HTMLButtonElement && target.dataset.searchResultKey
                        && target.closest('[role="dialog"]') === event.currentTarget) {
                        handleSearchKeyDown(event, target)
                        event.preventDefault()
                    }
                }}
                onKeyUp={(event) => {
                    const target = event.target
                    if (target instanceof HTMLButtonElement && target.dataset.searchResultKey
                        && target.closest('[role="dialog"]') === event.currentTarget) handleSearchKeyUp(event)
                }}
                onKeyDown={(event) => {
                    if (!matchesSessionSearchShortcut(event, dialog.shortcut)
                        || !isGlobalChatShortcutInScope(event.nativeEvent)
                        || !(event.target instanceof Element)
                        || event.target.closest('[role="dialog"]') !== event.currentTarget) return
                    if (event.repeat) {
                        event.preventDefault()
                        return
                    }
                    if (!isChatShortcutEvent(event.nativeEvent)) return
                    event.preventDefault()
                    setSearchMode(mode => mode === 'metadata' ? 'content' : 'metadata')
                    event.currentTarget.querySelector<HTMLInputElement>('input[type="search"]')?.focus()
                }}
                onCloseAutoFocus={(event) => {
                    event.preventDefault()
                    dialog.onCloseAutoFocus()
                }}
                onEscapeKeyDown={(event) => {
                    if (event.isComposing || event.keyCode === 229) {
                        event.preventDefault()
                        return
                    }
                    const selector = '[data-session-list-action-menu]'
                    const focusedMenu = (event.target instanceof Element ? event.target.closest(selector) : null)
                        ?? document.activeElement?.closest(selector)
                    const menu = focusedMenu && searchDialogRef.current?.contains(focusedMenu)
                        ? focusedMenu : searchDialogRef.current?.querySelector(selector)
                    const menuId = menu?.getAttribute('data-session-list-action-menu')
                    if (!menuId) return
                    event.preventDefault()
                    // The menu's document listener dismisses it on this same keydown.
                    const trigger = searchDialogRef.current?.querySelector<HTMLElement>(
                        `[aria-controls="${CSS.escape(menuId)}"]`
                    )
                    queueMicrotask(() => trigger?.focus({ preventScroll: true }))
                }}
            >
                <DialogTitle className="sr-only">{t('settings.shortcuts.action.sessionSearch')}</DialogTitle>
                <p ref={searchResultStatusRef} role="status" aria-atomic="true" className="sr-only" data-testid="search-result-announcement" />
                {list}
            </DialogContent>
        </Dialog>
    )
}
