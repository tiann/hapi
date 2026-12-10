import { isLiveLifecycleState } from '@hapi/protocol/sessionLifecycle'
import { createContext, Fragment, memo, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import * as Popover from '@radix-ui/react-popover'
import { SessionListScrollAnchor } from './SessionListScrollAnchor'
import type { SessionContentSearchResponse, SessionSummary } from '@/types/api'
import type { ApiClient } from '@/api/client'
import { collectGroupMembers, layoutSessionGroups, summarizeGroupMembers } from '@/lib/sessionGroups'
import { DissolveGroupDialog, getGroupDissolveTargets } from '@/components/DissolveGroupDialog'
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
import { sessionArchiveMutationKey, sessionPinMutationKey, sessionReopenMutationKey, sessionReopenStatusMutationKey, subscribeToConfirmedSessionLifecycle, subscribeToReopenStart, useSessionActions } from '@/hooks/mutations/useSessionActions'
import { useIsMutating, useQueryClient } from '@tanstack/react-query'
import { SessionActionMenu } from '@/components/SessionActionMenu'
import { SessionExportDialog } from '@/components/SessionExportDialog'
import { RenameSessionDialog } from '@/components/RenameSessionDialog'
import { LinkPrDialog } from '@/components/LinkPrDialog'
import { ConfirmDialog } from '@/components/ui/ConfirmDialog'
import { ArchiveSessionDialog, archiveFailureToast, archiveSuccessToast } from '@/components/ArchiveSessionDialog'
import { SessionLifecycleProgress } from '@/components/SessionLifecycleProgress'
import { DeleteSessionDialog } from '@/components/DeleteSessionDialog'
import { ProjectGroupRow } from '@/components/ProjectGroupRow'
import { ArchiveIcon, CheckIcon, CopyIcon, InfoIcon, LoaderIcon, MarkAllReadIcon, PinOffIcon } from '@/components/icons'
import { useFue } from '@/lib/use-fue'
import { FueCallout, FueDot } from '@/components/Fue'
import { safeCopyToClipboard } from '@/lib/clipboard'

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
    compareDescWithKeyTiebreak,
    compareSessionsByOrderKeyDesc
} from '@hapi/protocol'
import { createSessionComparator, getSessionSortKey } from '@/lib/sessionListOrder'
import { classifySessionAttention, sessionIsUnread } from '@/lib/sessionAttention'
import {
    getSessionLastSeenAt,
    getSessionLastSeenSnapshot,
    getSessionManualUnreadAt,
    getUnreadSessionCount,
    markAllSessionsSeen,
    useSessionLastSeenVersion
} from '@/lib/sessionLastSeen'
import { useSessionRowTooltipIds } from '@/components/HoverTooltip'
import { canRetryReopen, isReopenUnconfirmed, reopenErrorMessage, reopenErrorMessageKey } from '@/lib/reopenError'
import { resolveCursorReopenGate } from '@/lib/sessionResume'
import { getSessionTitle, hasSessionTitleSignal } from '@/lib/sessionTitle'
import { getWorktreeSessionLabel } from '@/lib/sessionWorktreeLabel'
import {
    disambiguateProjectGroupTitles,
    getSessionProjectKey,
    getSessionProjectLabel,
    getSessionProjectPath
} from '@/lib/sessionProjectLabel'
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
    getPrimaryGithubPrRef,
    resolveGithubPrChipDisplay
} from '@hapi/protocol'
import { formatGithubPrChipDetailParts, SessionPrChip } from '@/components/SessionPrChip'
import { useScratchlistSessionIds } from '@/hooks/queries/useScratchlistSessionIds'
import { CalendarIcon, formatDateValue, parseLocalDate, SessionDateRangePicker } from '@/components/SessionDateFilter'
import { Spinner } from '@/components/Spinner'
import { useAddToast, useIsCurrentToastConnection, useRemoveReopenToast, type Toast } from '@/lib/toast-context'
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

const MACHINE_LOCAL_AGENT_FLAVORS = new Set(['codex', 'claude', 'pi', 'opencode'])

export function getSessionDedupKey(session: SessionSummary): string | null {
    const agentId = session.metadata?.agentSessionId?.trim()
    if (!agentId) return null
    // Scope by flavor: agentSessionId is flattened from native ids and can retain a
    // stale cross-flavor value (codexSessionId ?? claudeSessionId ?? ...).
    const flavor = session.metadata?.flavor ?? 'unknown'
    // These native ids live in one machine's local store, and the hub keeps
    // sessions recorded on different machines apart: hiding one behind the
    // other would make an imported session look deleted.
    const machineId = MACHINE_LOCAL_AGENT_FLAVORS.has(flavor) ? session.metadata?.machineId : undefined
    return machineId ? `${flavor}:${machineId}:${agentId}` : `${flavor}:${agentId}`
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
        const winner = group[0]!
        result.push(winner)
        // Hub skips merge when two rows stay active — keep job-bearing losers so the
        // outliving meter is not hidden behind a jobless duplicate winner.
        // A second live Claude row is a real process the hub will not merge;
        // hiding it would leave no way to reach (or stop) it.
        for (const duplicate of group.slice(1)) {
            if (hasRunningAttachedJob(duplicate) || (duplicate.active && duplicate.metadata?.flavor === 'claude')) {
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
 * List-view status filter with the #1404 jobs exception on "active": idle rows
 * that still have a running attachedJob stay visible (and stay out of archived).
 */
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
        const key = getSessionProjectKey(session.metadata)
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

    const visible: SessionSummary[] = sessions.filter((session, index) => {
        return index < limit || requiredIds.has(session.id)
    })

    for (let index = visible.length - 1; visible.length > limit && index >= 0; index -= 1) {
        const session = visible[index]
        if (!session || requiredIds.has(session.id)) continue
        visible.splice(index, 1)
    }

    return visible
}

export function shouldShowPinnedDivider(sessions: SessionSummary[], index: number): boolean {
    if (index <= 0 || index >= sessions.length) return false
    return Boolean(sessions[index - 1]?.pinned) && !sessions[index]?.pinned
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
    showDateFilter?: boolean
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
                    scopeFue.engage()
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
                {scopeFue.status !== 'acknowledged' ? (
                    <FueDot
                        pulsing={scopeFue.status === 'unseen'}
                        ariaLabel={t('fue.newFeatureDot')}
                    />
                ) : null}
            </button>
            {scopeFue.status === 'engaging' ? (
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

    const renderSearchMatchMode = () => canChangeSearchMatchMode && searchMode === 'metadata' ? (
        <div className="relative shrink-0">
            <button
                type="button"
                aria-label={t('sessions.search.scope.toggle')}
                aria-expanded={searchMatchModeOpen}
                onClick={() => setSearchMatchModeOpen(open => !open)}
                className="flex h-full w-auto items-center gap-0.5 border-r border-[var(--app-border)] px-1.5 text-xs leading-none text-[var(--app-hint)] transition-colors hover:text-[var(--app-fg)]"
            >
                <span className="shrink-0 whitespace-nowrap leading-none">
                    {t(`sessions.search.scope.${searchMatchMode}`)}
                </span>
                <ChevronDownIcon className={cn(
                    'h-3.5 w-3.5 shrink-0 transition-transform duration-200',
                    searchMatchModeOpen && 'rotate-180'
                )} />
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
                const related = event.relatedTarget as Element | null
                // The scope FueCallout portals to document.body, so it's
                // never a DOM descendant of this container — without this
                // check, focusing its "Got it" button reads as focus leaving
                // and collapses the search bar out from under it.
                if (related?.closest('[data-fue-callout]')) return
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

// A row with an open menu or dialog holds its collapsed panel mounted.
const CollapsiblePanelHoldContext = createContext<((held: boolean) => void) | null>(null)
const CollapsiblePanelOpenContext = createContext(true)

type QuickUnpinFocusTarget = { sessionId: string; pending: boolean }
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

type ReopenResultFeedback = {
    title: string
    sessionTitle: string
    action?: NonNullable<Toast['action']>
    secondaryAction?: NonNullable<Toast['action']>
    checking?: boolean
} & ({ kind: 'success'; targetId: string; sourceId: string } | { kind: 'error' | 'unconfirmed'; body?: string; targetId?: string })
type ReopenFeedback = { kind: 'pending' } | ReopenResultFeedback

const REOPEN_SUCCESS_DURATION_MS = 6000

type SessionItemProps = {
    onRequestDelete: (session: SessionSummary) => void
    session: SessionSummary
    onSelect: (sessionId: string, targetMessageId?: string, targetMessageQuery?: string, pendingRequestId?: string) => void
    reopenFeedback?: ReopenFeedback
    onReopenFeedback: (id: string, feedback: ReopenFeedback | null) => void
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
    /** Stopped rows show the stop time they are ordered by (Active first). */
    showStoppedTime?: boolean
    /** Leader of a session group: its members, folded under this row. */
    groupSummary?: SessionGroupRowSummary
    /** Every member of the group this row leads, for the dissolve action. */
    groupMembers?: readonly SessionSummary[]
    onToggleGroup?: (leaderId: string, open: boolean) => void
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
        <div className="-mt-1.5 flex min-w-0 basis-full pb-1.5 pl-[2.75rem] pr-2" data-testid="session-group-summary">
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
        reopenFeedback,
        onReopenFeedback,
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
        showStoppedTime = false,
        groupSummary,
        groupMembers,
        onToggleGroup
    } = props
    const { haptic } = usePlatform()
    const [menuOpen, setMenuOpen] = useState(false)
    const [menuAnchorPoint, setMenuAnchorPoint] = useState<{ x: number; y: number }>({ x: 0, y: 0 })
    const [renameOpen, setRenameOpen] = useState(false)
    const [linkPrOpen, setLinkPrOpen] = useState(false)
    const [exportOpen, setExportOpen] = useState(false)
    const [archiveOpen, setArchiveOpen] = useState(false)
    const [dissolveOpen, setDissolveOpen] = useState(false)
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
    const menuTriggerRef = useRef<HTMLButtonElement | null>(null)
    const recoveryButtonRef = useRef<HTMLButtonElement>(null)
    const recoveryFocusedRef = useRef(false)
    const menuId = useId()
    const quickUnpinFocusRef = useContext(QuickUnpinFocusContext)
    const panelOpen = useContext(CollapsiblePanelOpenContext)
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
    const canReopenAfterArchive = Boolean(api && s.metadata?.path && !cursorReopenDisabledReason
        && !(s.metadata.flavor === 'cursor' && !s.metadata.agentSessionId && s.hasConversationContent))

    const { archiveSession, reopenSession, checkReopenStatus: readReopenStatus, hasUnconfirmedReopen, hasPendingLifecycleAction, renameSession, upsertExternalRef, removePrimaryExternalRef, suggestSessionTitle, updateSessionSummary, setPinMode, isPending } = useSessionActions(
        api,
        s.id,
        s.metadata?.flavor ?? null
    )
    const checkingReopenOutcome = hasUnconfirmedReopen()
    const reopenInProgress = useRef(false)
    const checkingStatus = reopenFeedback?.kind === 'unconfirmed' && reopenFeedback.checking
    useLayoutEffect(() => {
        if (reopenFeedback?.kind === 'unconfirmed' || !recoveryFocusedRef.current) return
        recoveryFocusedRef.current = false
        if (document.activeElement === document.body) rowButtonRef.current?.focus({ preventScroll: true })
    }, [reopenFeedback])
    const holdPanel = useContext(CollapsiblePanelHoldContext)
    const overlayOpen = menuOpen || renameOpen || linkPrOpen || exportOpen || archiveOpen || dissolveOpen || forkFlowOpen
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

    const reportReopenSuccess = (sessionId: string) => {
        if (sessionId !== s.id) onReopenFeedback(s.id, null)
        onReopenFeedback(sessionId, {
            kind: 'success',
            title: t('session.reopened.title'),
            sessionTitle: getSessionTitle(s),
            targetId: sessionId,
            sourceId: s.id,
            action: { label: t('session.action.enter'), onClick: () => onSelect(sessionId) },
        })
    }

    const reportReopenFailure = (message: string, retry = true) => {
        onReopenFeedback(s.id, {
            kind: 'error',
            title: t('dialog.reopen.errorTitle'),
            body: message,
            sessionTitle: getSessionTitle(s),
            action: retry ? { label: t('button.retry'), onClick: () => void handleReopen() } : undefined,
        })
    }

    const reportUnconfirmedReopen = (message = t('dialog.reopen.unconfirmedDescription'), canRetryOffline = false) => {
        onReopenFeedback(s.id, {
            kind: 'unconfirmed',
            title: t('dialog.reopen.unconfirmed'),
            body: message,
            sessionTitle: getSessionTitle(s),
            action: { label: t('dialog.reopen.checkStatus'), onClick: () => void checkReopenStatus() },
            secondaryAction: canRetryOffline ? { label: t('button.retry'), onClick: () => void handleReopen(true) } : undefined,
        })
    }

    const checkReopenStatus = async () => {
        if (!api || reopenInProgress.current || hasPendingLifecycleAction()) return
        reopenInProgress.current = true
        onReopenFeedback(s.id, {
            kind: 'unconfirmed', checking: true,
            title: t('dialog.reopen.checkingStatus'),
            sessionTitle: getSessionTitle(s),
            action: { label: t('dialog.reopen.checkingStatus'), onClick: () => {} },
        })
        try {
            const result = await readReopenStatus()
            if (!result) {
                onReopenFeedback(s.id, null)
                return
            }
            const { sessionId: targetId, status, canRetryOffline } = result
            if (status === 'online') reportReopenSuccess(targetId)
            else if (status === 'archived' && targetId === s.id) reportReopenFailure(t('dialog.reopen.archivedRetry'))
            else if (status === 'pending' || status === 'quarantined') {
                const message = canRetryOffline ? 'dialog.reopen.cleanupRetry'
                    : status === 'pending' ? 'dialog.reopen.runnerPending' : 'dialog.reopen.cleanupPending'
                reportUnconfirmedReopen(t(message), canRetryOffline)
            } else if (targetId !== s.id) {
                reportReopenStopped(targetId, status === 'archived')
            } else reportUnconfirmedReopen(t('dialog.reopen.stillOffline'), canRetryOffline)
        } catch (error) {
            if (canRetryReopen(error)) reportUnconfirmedReopen(t('dialog.reopen.checkFailed'))
            else reportReopenFailure(t(reopenErrorMessageKey(error)), false)
        } finally {
            reopenInProgress.current = false
        }
    }

    const reportReopenStopped = (targetId: string, archived: boolean) => {
        const message = archived ? 'dialog.reopen.finalArchived'
            : targetId === s.id ? 'dialog.reopen.finalOffline' : 'dialog.reopen.replacementOffline'
        onReopenFeedback(s.id, {
            kind: 'error',
            title: t(message),
            sessionTitle: getSessionTitle(s), targetId,
            action: { label: t('session.action.view'), onClick: () => onSelect(targetId) },
        })
    }

    const handleReopen = async (retryOffline = false) => {
        if (!retryOffline && hasUnconfirmedReopen()) return await checkReopenStatus()
        if (reopenInProgress.current || hasPendingLifecycleAction()) return
        reopenInProgress.current = true
        onReopenFeedback(s.id, { kind: 'pending' })
        try {
            const result = await reopenSession({ retryOffline })
            if (result?.finalState) reportReopenStopped(result.sessionId, result.finalState === 'archived')
            else if (result) reportReopenSuccess(result.sessionId)
            else onReopenFeedback(s.id, null)
        } catch (error) {
            if (isReopenUnconfirmed(error)) reportUnconfirmedReopen(reopenErrorMessage(error, t('dialog.reopen.unconfirmedDescription')))
            else reportReopenFailure(reopenErrorMessage(error, t(reopenErrorMessageKey(error))), canRetryReopen(error))
        } finally {
            reopenInProgress.current = false
        }
    }

    const quickUnpinPending = useIsMutating({
        mutationKey: sessionPinMutationKey(s.id),
        exact: true,
        predicate: (mutation) => mutation.state.variables === 'none',
    }) > 0
    const isPinned = Boolean(s.pinned || s.globalPinned)
    // The row can lose its pinned flags before the unpin request settles;
    // keep the spinner until it does.
    const showQuickUnpin = isPinned || quickUnpinPending
    const handleQuickUnpin = async (event: MouseEvent<HTMLButtonElement>) => {
        const hadFocus = rowRef.current?.contains(document.activeElement) ?? false
        if (event.detail === 0 && hadFocus && quickUnpinFocusRef) {
            quickUnpinFocusRef.current = { sessionId: s.id, pending: true }
            // Keep focus on the row button before disabling or removing the
            // unpin button drops focus to document.body.
            rowButtonRef.current?.focus({ preventScroll: true })
        }
        try {
            await setPinMode('none')
        } catch (error) {
            if (quickUnpinFocusRef?.current?.sessionId === s.id) {
                quickUnpinFocusRef.current = null
            }
            addToast({
                title: t('session.action.pinFailed'),
                body: error instanceof Error ? error.message : t('dialog.error.default'),
                sessionId: s.id,
                url: `/sessions/${s.id}`
            })
        } finally {
            if (quickUnpinFocusRef?.current?.sessionId === s.id) {
                quickUnpinFocusRef.current.pending = false
            }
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
    // Read from the shared mutation cache, not row state: the row remounts when
    // an archived session moves between sections (e.g. out of Active), and the
    // spinner must survive that until the request settles.
    const quickArchivePending = useIsMutating({ mutationKey: sessionArchiveMutationKey(s.id), exact: true }) > 0
    const reopenPending = useIsMutating({ mutationKey: sessionReopenMutationKey(s.id), exact: true }) > 0
    const reopenStatusPending = useIsMutating({ mutationKey: sessionReopenStatusMutationKey(s.id), exact: true }) > 0
    const archiveNeedsConfirmation = s.thinking || s.pendingRequestsCount > 0 || (s.backgroundTaskCount ?? 0) > 0
    // The row can turn inactive before the archive request settles (the hub
    // still confirms cleanup); keep the spinner until it does.
    const canArchive = s.active || isLiveLifecycleState(s.metadata?.lifecycleState)
    const showQuickArchive = s.active || quickArchivePending
    const quickActionCount = (showQuickUnpin ? 1 : 0) + (showQuickArchive ? 1 : 0)
    const hasQuickAction = quickActionCount > 0
    const showRowMenu = !s.active || checkingReopenOutcome
    const openRowMenu = (trigger: HTMLButtonElement, point?: { x: number; y: number }) => {
        const bounds = trigger.getBoundingClientRect()
        menuTriggerRef.current = trigger
        setMenuAnchorPoint(point ?? { x: bounds.left + bounds.width / 2, y: bounds.bottom })
        setMenuOpen(true)
    }
    const reopenAfterArchive = canReopenAfterArchive ? () => void handleReopen() : undefined
    const handleQuickArchive = async () => {
        if (hasPendingLifecycleAction()) return
        if (archiveNeedsConfirmation) {
            setArchiveOpen(true)
            return
        }
        try {
            await archiveSession()
            addToast(archiveSuccessToast(t, s.id, sessionName, reopenAfterArchive))
        } catch (error) {
            const message = error instanceof Error ? error.message : t('dialog.error.default')
            addToast(archiveFailureToast(t, s.id, sessionName, message))
        }
    }

    const supportsCurrentFork = s.active && s.metadata?.flavor === 'codex'
        && s.metadata?.conversationHistory?.forkCurrent === true
    const supportsArchivedFork = !s.active && s.metadata?.flavor === 'codex'
        && s.metadata?.lifecycleState === 'archived'
        && Boolean(s.metadata.agentSessionId && s.metadata.machineId)
    const supportsCompletedFork = s.metadata?.conversationHistory?.forkLatestCompleted === true
    const forkDisabledReason = supportsCurrentFork && s.thinking && !supportsCompletedFork ? t(s.metadata?.conversationHistory?.forkLatestCompleted === false ? 'session.action.forkNoCompleted' : 'session.action.forkRunning') : undefined

    const longPressHandlers = useLongPress({
        onLongPress: (point) => {
            haptic.impact('medium')
            if (rowButtonRef.current) openRowMenu(rowButtonRef.current, point)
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
        if (event.target !== event.currentTarget) return
        if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
            event.preventDefault()
            openRowMenu(event.currentTarget)
            return
        }
        if (!selected) return
        const pendingRequestId = s.pendingRequests?.[0]?.id
        if (!pendingRequestId || (event.key !== 'Enter' && event.key !== ' ')) return
        event.preventDefault()
        onSelect(s.id, undefined, undefined, pendingRequestId)
    }
    const sessionName = getSessionTitle(s)
    // Read only while the menu is open: it consults the unconfirmed-archive store.
    const canDissolveGroup = menuOpen && api && groupMembers && groupMembers.length > 0
        ? getGroupDissolveTargets(s, groupMembers, api.getReadStateScope?.() ?? null).live.length > 0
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
    const hasScheduleTooltip = showDetailedStatus && s.futureScheduledMessageCount > 0
    const { attentionId, scheduleId, describedBy } = useSessionRowTooltipIds(
        Boolean(attention),
        hasScheduleTooltip
    )
    const showReopenSuccess = !quickArchivePending && !reopenPending && reopenFeedback?.kind === 'success'
    const showReopenError = !quickArchivePending && !reopenPending && reopenFeedback && reopenFeedback.kind !== 'success' && reopenFeedback.kind !== 'pending'
        && (!s.active || reopenFeedback.kind === 'unconfirmed')
    return (
        <>
            <div
                ref={rowRef}
                className={`session-list-row relative flex w-full items-start rounded-lg transition-colors${groupSummary || showReopenError ? ' flex-wrap' : ''}`}
                data-session-row-id={s.id}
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
                    data-session-scroll-anchor
                    className="session-list-item group/session-row flex min-w-0 flex-1 flex-col gap-1 py-2 pl-2.5 pr-2 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] select-none rounded-lg"
                    style={{ WebkitTouchCallout: 'none' }}
                    aria-current={selected ? 'page' : undefined}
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
                    <SessionLifecycleProgress active={s.active} archiving={quickArchivePending} reopening={reopenPending} />
                    {showReopenSuccess ? (
                        <span role="status" data-reopen-result className="flex items-center gap-1.5 text-xs text-[var(--app-badge-success-text)]">
                            <CheckIcon aria-hidden="true" className="h-3 w-3 shrink-0" />
                            {reopenFeedback.title}
                        </span>
                    ) : null}
                </button>
                {githubPrAwarenessEnabled && primaryPrRef ? (
                    <div
                        data-testid="session-pr-chip-wrap"
                        className="flex shrink-0 items-center self-start py-2 pr-2"
                        style={hasQuickAction
                            ? { paddingRight: 'calc(var(--session-row-action-span, 2rem) + 0.5rem)' }
                            : undefined}
                    >
                        <SessionPrChip
                            refs={s.metadata?.externalRefs}
                            displayProfile={prChipDisplay}
                            nowMs={prNowMs}
                            interactive
                        />
                    </div>
                ) : null}
                {showRowMenu ? (
                    <button
                        type="button"
                        aria-label={t('session.more')}
                        aria-haspopup="menu"
                        aria-expanded={menuOpen}
                        aria-controls={menuOpen ? menuId : undefined}
                        title={t('session.more')}
                        className={`flex min-h-8 min-w-8 shrink-0 items-center justify-center self-start rounded-md text-[var(--app-hint)] hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11 ${quickActionCount === 2 ? 'mr-16' : quickActionCount === 1 ? 'mr-8' : ''}`}
                        onPointerDown={event => event.stopPropagation()}
                        onClick={event => {
                            if (menuOpen && menuTriggerRef.current === event.currentTarget) {
                                setMenuOpen(false)
                                event.currentTarget.focus({ preventScroll: true })
                            }
                            else openRowMenu(event.currentTarget)
                        }}
                    >
                        <MoreHorizontalIcon className="h-4 w-4" />
                    </button>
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
                                disabled={quickArchivePending || reopenPending || reopenStatusPending}
                                onClick={() => void handleQuickArchive()}
                            >
                                {quickArchivePending
                                    ? <LoaderIcon className="h-4 w-4 animate-spin" />
                                    : <ArchiveIcon className="h-4 w-4" />}
                            </button>
                        ) : null}
                    </div>
                ) : null}
                {showReopenError ? (
                    <div data-reopen-result className="flex w-full items-start justify-between gap-2 px-2.5 pb-2 text-xs">
                        <p role={checkingStatus ? 'status' : 'alert'} className={`min-w-0 [overflow-wrap:anywhere] ${checkingStatus ? 'text-[var(--app-hint)]' : 'text-[var(--app-badge-error-text)]'}`}>
                            <span className="font-medium">{reopenFeedback.title}</span>
                            {reopenFeedback.body ? <><br />{reopenFeedback.body}</> : null}
                        </p>
                        {reopenFeedback.action ? (
                            <div className="flex shrink-0 flex-col items-end">
                                <button
                                    ref={recoveryButtonRef}
                                    type="button"
                                    aria-disabled={checkingStatus || reopenStatusPending || quickArchivePending || undefined}
                                    aria-label={checkingStatus ? reopenFeedback.action.label : undefined}
                                    className="min-h-8 shrink-0 rounded px-1.5 py-1 text-[var(--app-link)] hover:bg-[var(--app-subtle-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] aria-disabled:opacity-70 [@media(pointer:coarse)]:min-h-11"
                                    onClick={() => {
                                        if (checkingStatus) return
                                        recoveryFocusedRef.current = document.activeElement === recoveryButtonRef.current
                                        reopenFeedback.action?.onClick()
                                    }}
                                >
                                    {checkingStatus ? <LoaderIcon className="h-4 w-4 motion-safe:animate-spin" /> : reopenFeedback.action.label}
                                </button>
                                {reopenFeedback.secondaryAction ? <button
                                    type="button"
                                    className="min-h-8 rounded px-1.5 py-1 text-[var(--app-link)] hover:bg-[var(--app-subtle-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] [@media(pointer:coarse)]:min-h-11"
                                    onClick={event => {
                                        recoveryFocusedRef.current = document.activeElement === event.currentTarget
                                        reopenFeedback.secondaryAction?.onClick()
                                    }}
                                >{reopenFeedback.secondaryAction.label}</button> : null}
                            </div>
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
                isOpen={menuOpen}
                onClose={() => setMenuOpen(false)}
                onEscape={() => {
                    setMenuOpen(false)
                    menuTriggerRef.current?.focus({ preventScroll: true })
                }}
                menuId={menuId}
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
                onArchive={() => setArchiveOpen(true)}
                onDissolveGroup={canDissolveGroup ? () => setDissolveOpen(true) : undefined}
                onReopen={!checkingReopenOutcome && cursorReopenDisabledReason ? undefined : () => {
                    rowButtonRef.current?.focus({ preventScroll: true })
                    void handleReopen()
                }}
                lifecycleActionPending={quickArchivePending || reopenPending || reopenStatusPending}
                reopening={reopenPending}
                checkingReopenOutcome={checkingReopenOutcome}
                reopenDisabledReason={checkingReopenOutcome ? undefined : cursorReopenDisabledReason}
                reopenHint={checkingReopenOutcome ? undefined : cursorReopenUnverifiedHint}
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
                    onReopen={reopenAfterArchive}
                    isPending={isPending || quickArchivePending || reopenPending}
                    isConfirmDisabled={reopenStatusPending}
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
    selectedSessionId?: string | null
}) {
    const { t } = useTranslation()
    const addToast = useAddToast()
    const queryClient = useQueryClient()
    const isCurrentConnection = useIsCurrentToastConnection()
    const removeReopenToast = useRemoveReopenToast()
    const {
        renderHeader = true,
        api,
        titleSuggestionAvailable = false,
        selectedSessionId,
        machineLabelsById = {},
        machinesById = {},
        onNewSessionInDirectory
    } = props
    const [reopenFeedbackById, setReopenFeedbackById] = useState<ReadonlyMap<string, ReopenFeedback>>(() => new Map())
    const unresolvedReopens = useRef(new Map<string, ReopenResultFeedback>())
    const reopenFeedbackTimers = useRef(new Map<string, ReturnType<typeof setTimeout>>())
    const reopenToastsShown = useRef(new WeakSet<ReopenResultFeedback>())
    const mountedList = useRef(true)
    const reopeningIds = useMemo(() => new Set<string>(), [isCurrentConnection])
    const scrollContainerRef = useRef<HTMLDivElement>(null)
    const addReopenToast = useCallback((id: string, feedback: ReopenResultFeedback, replaceOnly = false) => {
        const hasReplacementLink = feedback.kind === 'error' && feedback.targetId !== undefined
        return addToast({
            title: feedback.title,
            body: feedback.kind !== 'success' && feedback.body ? `${feedback.sessionTitle} · ${feedback.body}` : feedback.sessionTitle,
            sessionId: feedback.targetId ?? '',
            sessionLinkLabel: hasReplacementLink ? feedback.action?.label : undefined,
            url: '',
            action: hasReplacementLink ? undefined : feedback.action,
            secondaryAction: feedback.secondaryAction,
            reopenFeedback: {
                key: feedback.kind === 'success' ? feedback.sourceId : id,
                checking: feedback.checking,
                unconfirmed: feedback.kind === 'unconfirmed',
            },
        }, { replaceOnly })
    }, [addToast])
    const setReopenFeedback = useCallback((id: string, feedback: ReopenFeedback | null) => {
        if (!isCurrentConnection()) return
        if (!mountedList.current) {
            if (feedback && feedback.kind !== 'pending') addReopenToast(id, feedback)
            else if (feedback?.kind === 'pending') removeReopenToast(id)
            return
        }
        if (feedback?.kind === 'unconfirmed') unresolvedReopens.current.set(id, feedback)
        else unresolvedReopens.current.delete(id)
        if (feedback?.kind === 'pending') removeReopenToast(id)
        const timer = reopenFeedbackTimers.current.get(id)
        if (timer !== undefined) {
            clearTimeout(timer)
            reopenFeedbackTimers.current.delete(id)
        }
        setReopenFeedbackById(previous => {
            if (!feedback && !previous.has(id)) return previous
            const next = new Map(previous)
            if (feedback) next.set(id, feedback)
            else next.delete(id)
            return next
        })
        if (feedback?.kind === 'success') {
            reopeningIds.add(id)
            reopenFeedbackTimers.current.set(id, setTimeout(() => {
                reopenFeedbackTimers.current.delete(id)
                setReopenFeedbackById(previous => {
                    const next = new Map(previous)
                    next.delete(id)
                    return next
                })
            }, REOPEN_SUCCESS_DURATION_MS))
        }
    }, [addReopenToast, isCurrentConnection, removeReopenToast, reopeningIds])
    useLayoutEffect(() => subscribeToConfirmedSessionLifecycle(queryClient, (id, action) => {
        if (!isCurrentConnection()) return
        if (action === 'archive') reopeningIds.delete(id)
        if (action === 'archive' || unresolvedReopens.current.has(id)) setReopenFeedback(id, null)
    }), [isCurrentConnection, queryClient, reopeningIds, setReopenFeedback])
    useLayoutEffect(() => subscribeToReopenStart(queryClient, (id, fromDetail) => {
        if (!isCurrentConnection()) return
        reopeningIds.add(id)
        if (fromDetail) setReopenFeedback(id, null)
    }), [isCurrentConnection, queryClient, reopeningIds, setReopenFeedback])
    useLayoutEffect(() => {
        // The child scroll anchor sees the presence change before this cleanup.
        for (const id of reopeningIds) {
            const session = props.sessions.find(row => row.id === id)
            if (!session || session.active) reopeningIds.delete(id)
        }
    }, [props.sessions, reopeningIds])
    useLayoutEffect(() => {
        mountedList.current = true
        setReopenFeedbackById(previous => previous.size ? new Map() : previous)
        const timers = reopenFeedbackTimers.current
        const unresolved = unresolvedReopens.current
        return () => {
            mountedList.current = false
            for (const timer of timers.values()) clearTimeout(timer)
            timers.clear()
            for (const [id, feedback] of unresolved) {
                if (!reopenToastsShown.current.has(feedback)) {
                    addReopenToast(id, feedback)
                }
            }
            unresolved.clear()
        }
    }, [addReopenToast])
    useLayoutEffect(() => {
        if (!reopenFeedbackById.size) return
        const container = scrollContainerRef.current
        let frame = 0
        const announceClippedResults = () => {
            const viewport = container?.getBoundingClientRect()
            const top = Math.max(0, viewport?.top ?? 0)
            const bottom = Math.min(window.innerHeight, viewport?.bottom ?? 0)
            const results = Array.from(container?.querySelectorAll<HTMLElement>('[data-reopen-result]') ?? [])
            for (const [id, feedback] of reopenFeedbackById) {
                if (feedback.kind === 'pending' || reopenToastsShown.current.has(feedback)) continue
                const visible = bottom > top && results.some(result => {
                    if (result.closest<HTMLElement>('[data-session-row-id]')?.dataset.sessionRowId !== id
                        || result.closest('.collapsible-panel:not([data-open])')) return false
                    const bounds = result.getBoundingClientRect()
                    if (bounds.height <= 0 || bounds.top < top || bounds.bottom > bottom) return false
                    const hit = document.elementFromPoint?.(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2)
                    return !hit || result.contains(hit) || hit.contains(result)
                })
                if (visible) {
                    if (addReopenToast(id, feedback, true)) reopenToastsShown.current.add(feedback)
                    continue
                }
                reopenToastsShown.current.add(feedback)
                addReopenToast(id, feedback)
            }
        }
        const scheduleCheck = () => {
            cancelAnimationFrame(frame)
            frame = requestAnimationFrame(announceClippedResults)
        }
        // The scroll anchor layout update runs before this check.
        announceClippedResults()
        container?.addEventListener('scroll', scheduleCheck, { passive: true })
        window.addEventListener('resize', scheduleCheck)
        return () => {
            cancelAnimationFrame(frame)
            container?.removeEventListener('scroll', scheduleCheck)
            window.removeEventListener('resize', scheduleCheck)
        }
    })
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
    const { view: listView, setView: setListView } = useSessionListView()
    const listComparator = useMemo(() => createSessionComparator(listView), [listView])
    const lastSeenVersion = useSessionLastSeenVersion()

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
        (session: SessionSummary) => sessionIsUnread(session, {
            lastSeenAt: getSessionLastSeenAt(session.id),
            manualUnreadAt: getSessionManualUnreadAt(session.id, session.readState)
        }),
        [lastSeenVersion] // eslint-disable-line react-hooks/exhaustive-deps
    )
    const { keepUnreadSessionsVisible } = useKeepUnreadSessionsVisible()
    // Unread rows may bypass the preview cap, never their parent folder.
    const previewIsUnread = keepUnreadSessionsVisible ? isSessionUnread : undefined
    const { pinInProgressMode } = usePinInProgressSessions()
    // List sort/filter lives in SessionListView (#2263); jobs mode is #1404.
    const effectivePinInProgressMode: PinInProgressMode = pinInProgressMode
    const { machineFilter, setMachineFilter } = useSessionListMachineFilter()
    const showDetailedStatus = sessionListStatusMode === 'detailed'
    const [searchQuery, setSearchQuery] = useState('')
    const [searchMode, setSearchMode] = useState<'metadata' | 'content'>('metadata')
    const [searchMatchMode, setSearchMatchMode] = useState<SessionSearchMode>('default')
    const [contentSearchResponse, setContentSearchResponse] = useState<SessionContentSearchResponse | null>(null)
    const [contentSearchLoading, setContentSearchLoading] = useState(false)
    const [contentSearchError, setContentSearchError] = useState(false)
    const [searchExpanded, setSearchExpanded] = useState(false)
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
    const [toolbarChrome, setToolbarChrome] = useState({ morePx: TOOLBAR_MORE_PX, gapPx: TOOLBAR_GAP_PX })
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
    const ephemeralFilter = isSearchFiltering || showScratchlistOnly || showActiveOnly || showWorkingOnly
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

    const sidebarSessions = useMemo(
        () => prepareSidebarSessions(props.sessions, selectedSessionId),
        [props.sessions, selectedSessionId]
    )
    const readableSessions = useMemo(
        () => props.sessions.filter(session => shouldShowSessionInSidebar(session, selectedSessionId)),
        [props.sessions, selectedSessionId]
    )
    // Keep status filtering separate from the unread lens. Machine choices are
    // derived from this set, so selecting a machine with no unread matches must
    // stay an empty intersection instead of falling back to another machine.
    const allSessions = useMemo(
        () => filterSessionsForListStatus(sidebarSessions, listView.status, selectedSessionId),
        [sidebarSessions, selectedSessionId, listView.status]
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
            : allSessions.filter(session => sessionMatchesTimeRange(session, timeRange, selectedSessionId)),
        [allSessions, selectedSessionId, timeRange?.start, timeRange?.end] // eslint-disable-line react-hooks/exhaustive-deps
    )
    const searchScoreIndex = useMemo(
        () => searchMatchMode === 'default' && hasTextQuery
            ? buildSessionSearchScoreIndex(timeScopedSessions, normalizedQuery, resolveMachineLabel)
            : null,
        [hasTextQuery, searchMatchMode, timeScopedSessions, normalizedQuery, machineLabelsById] // eslint-disable-line react-hooks/exhaustive-deps
    )
    const visibleSessions = useMemo(
        () => {
            if (contentSearchActive) {
                const results = contentSearchResponse?.results.map((result) => result.session) ?? []
                const prepared = prepareSidebarSessions(results, selectedSessionId)
                const byStatus = filterSessionsForListStatus(prepared, listView.status, selectedSessionId)
                const unreadFiltered = listView.unreadOnly
                    ? filterUnreadSessionsOnly(byStatus, isSessionUnread, selectedSessionId)
                    : byStatus
                return unreadFiltered.filter(session => sessionMatchesTimeRange(session, timeRange, selectedSessionId))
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
        [allSessions, contentSearchActive, contentSearchResponse, hasTextQuery, isFiltering, normalizedQuery, searchMatchMode, searchScoreIndex, selectedSessionId, listView.status, listView.unreadOnly, isSessionUnread, machineLabelsById, timeScopedSessions, timeRange?.start, timeRange?.end] // eslint-disable-line react-hooks/exhaustive-deps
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
        : soleRegisteredMachine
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
        let filtered = allSessions.filter(session => sessionMatchesTimeRange(session, timeRange, selectedSessionId))
        if (listView.unreadOnly) {
            filtered = filterUnreadSessionsOnly(
                filtered,
                isSessionUnread,
                selectedSessionId
            )
        }
        if (showActiveOnly) {
            filtered = filterActiveSessionsOnly(filtered, selectedSessionId)
        }
        if (showWorkingOnly) {
            filtered = filterWorkingSessionsOnly(filtered, selectedSessionId)
        }
        if (showScratchlistOnly) {
            if (isScratchlistStatusLoading || scratchlistStatusError) return []
            filtered = filterScratchlistSessionsOnly(filtered, selectedSessionId, scratchlistSessionIds)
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
        selectedSessionId,
        showScratchlistOnly,
        showActiveOnly,
        showWorkingOnly,
        listView.unreadOnly,
        timeRange?.start,
        timeRange?.end
    ])

    const contentSearchSessionIds = useMemo(
        () => contentSearchCandidateSessions.map(session => session.id),
        [contentSearchCandidateSessions]
    )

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
    }, [api, contentSearchReady, contentSearchSessionIds, normalizedQuery])


    // Apply the session lens after search/time and before machine scope — so
    // machineFilters (from allSessions) stay stable. Filtering into allSessions
    // would drop machines with zero matching sessions and clear a persisted
    // machine selection.
    const sessionFilteredSessions = useMemo(() => {
        let filtered = listView.unreadOnly
            ? filterUnreadSessionsOnly(visibleSessions, isSessionUnread, selectedSessionId)
            : visibleSessions
        // Active and Working are AND-composed with the other lenses (#2002).
        // These temporary filters leave the saved Show choice intact.
        if (showActiveOnly) {
            filtered = filterActiveSessionsOnly(filtered, selectedSessionId)
        }
        if (showWorkingOnly) {
            filtered = filterWorkingSessionsOnly(filtered, selectedSessionId)
        }
        if (showScratchlistOnly) {
            if (isScratchlistStatusLoading || scratchlistStatusError) {
                return []
            }
            filtered = filterScratchlistSessionsOnly(
                filtered,
                selectedSessionId,
                scratchlistSessionIds
            )
        }
        return filtered
    }, [
        isScratchlistStatusLoading,
        lastSeenVersion,
        scratchlistSessionIds,
        scratchlistStatusError,
        selectedSessionId,
        showScratchlistOnly,
        showActiveOnly,
        showWorkingOnly,
        listView.unreadOnly,
        visibleSessions
    ])
    const machineFilteredSessions = useMemo(
        () => activeMachineFilter === null
            ? sessionFilteredSessions
            : sessionFilteredSessions.filter(session =>
                (session.metadata?.machineId ?? UNKNOWN_MACHINE_ID) === activeMachineFilter
            ),
        [sessionFilteredSessions, activeMachineFilter]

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
        return [...pinned].sort(listComparator)
    }, [topLevelSessions, rowSearchScoreIndex, hasTextQuery, listComparator])
    const runningSessions = useMemo(() => {
        const byRelevanceOrRecent = (a: SessionSummary, b: SessionSummary) => {
            if (rowSearchScoreIndex && hasTextQuery) {
                return compareSessionsBySearchRelevance(a, b, rowSearchScoreIndex)
            }
            return listComparator(a, b)
        }
        return bucketRunningGroups(topLevelSessions, groupMembersByLeader, effectivePinInProgressMode, byRelevanceOrRecent, api?.hubClock?.now())
    }, [api, listClockTick, topLevelSessions, groupMembersByLeader, effectivePinInProgressMode, rowSearchScoreIndex, hasTextQuery, listComparator])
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
                topLevelSessions.filter(session => !session.globalPinned && !inProgressIds.has(session.id)),
                // Search keeps its own contract: relevance first, then the stable
                // last-message order for ties, whatever the list view says.
                hasTextQuery ? undefined : listView
            )
            if (rowSearchScoreIndex && hasTextQuery) {
                return rankSessionGroupsBySearchRelevance(grouped, rowSearchScoreIndex)
            }
            return grouped
        },
        [runningSessions, topLevelSessions, rowSearchScoreIndex, hasTextQuery, listView]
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
        if (effectivePinInProgressMode === 'off') {
            return []
        }
        const visibleKeys = new Set(groups.map((group) => group.key))
        return allDirectoryGroups.filter((group) => !visibleKeys.has(group.key))
    }, [groups, allDirectoryGroups, effectivePinInProgressMode])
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
        if (foldKey && !ephemeralFilter) {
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
    const selectedMemberLeaderId = selectedSessionId
        ? sessionGroupLayout.leaderIdByMember.get(selectedSessionId)
        : undefined
    useEffect(() => {
        if (!selectedMemberLeaderId) return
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
            const next = new Map(prev)
            const currentLimit = Math.min(
                prev.get(group.key) ?? sessionPreviewLimit,
                group.sessions.length
            )
            const currentVisibleCount = getVisibleSessionPreview(group.sessions, {
                selectedSessionId: folderSelectedId,
                limit: currentLimit,
                isUnread: rowPreviewIsUnread,
                isRequired: rowHasWaitingMember
            }).length
            next.set(group.key, getNextSessionVisibleCount(
                Math.max(currentLimit, currentVisibleCount),
                sessionPreviewLimit,
                group.sessions.length
            ))
            return next
        })
    }

    const showFewerSessions = (group: SessionGroup) => {
        setSessionVisibleCounts(prev => {
            const next = new Map(prev)
            const current = Math.min(
                prev.get(group.key) ?? sessionPreviewLimit,
                group.sessions.length
            )
            const previous = getPreviousSessionVisibleCount(current, sessionPreviewLimit)
            if (previous <= sessionPreviewLimit) {
                next.delete(group.key)
            } else {
                next.set(group.key, previous)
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
                    aria-expanded={!collapsed || isFiltering}
                    onClick={onToggle}
                    onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault()
                            onToggle()
                        }
                    }}
                    title={t(titleKey)}
                >
                    <ChevronIcon className="h-3 w-3 shrink-0 text-[var(--app-hint)]/70" collapsed={collapsed && !isFiltering} />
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
                <CollapsiblePanel open={!collapsed || isFiltering}>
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
                                            reopenFeedback={reopenFeedbackById.get(s.id)}
                                            onReopenFeedback={setReopenFeedback}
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
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-[var(--app-hint)] opacity-0 transition-opacity duration-150 group-hover/project:opacity-100 focus-visible:opacity-100 hover:bg-[var(--app-secondary-bg)] hover:text-[var(--app-link)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"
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
            <div key={group.key} data-session-scroll-anchor data-session-scroll-project={group.key} className="pt-1 first:pt-0">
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
        if (memberListKey) {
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
        const members = groupMembersByLeader.get(leader.id) ?? []
        const allMembers = allGroupMembersByLeader.get(leader.id) ?? []
        if (members.length === 0) {
            // Every member is pinned elsewhere or filtered out. The leader
            // still leads a group, so the count and the group action stay.
            return allMembers.length === 0 ? {} : {
                groupSummary: { memberCount: allMembers.length, waiting: 0, working: 0, unread: 0, open: null },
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
            reopenFeedback={reopenFeedbackById.get(s.id)}
            onReopenFeedback={setReopenFeedback}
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
        />
    )

    /** The members of a session group, folded under their leader's row. */
    const renderGroupMembers = (leader: SessionSummary) => {
        const members = groupMembersByLeader.get(leader.id) ?? []
        if (members.length === 0) return null
        const open = isMemberListOpen(leader.id, members)
        const leaderProject = getSessionProjectPath(leader.metadata) ?? 'Other'
        const leaderMachineId = leader.metadata?.machineId ?? null
        // The leader row carries the count and the toggle; members indent
        // under its title so they read as nested.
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
        const previousLimit = getPreviousSessionVisibleCount(currentLimit, sessionPreviewLimit)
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
            <div key={group.key} data-session-scroll-anchor data-session-scroll-project={group.key} className="pt-1 first:pt-0">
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
                                        onClick={() => showFewerSessions(group)}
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

        if (globalPinnedSessions.some((session) => session.id === target.sessionId)) {
            if (!target.pending) quickUnpinFocusRef.current = null
            return
        }

        // An unpinned member returns to its group: reveal the member list,
        // then the leader's row wherever it lives.
        const targetLeaderId = sessionGroupLayout.leaderIdByMember.get(target.sessionId)
        const revealId = targetLeaderId ?? target.sessionId
        if (targetLeaderId) {
            if (!isMemberListOpen(targetLeaderId, groupMembersByLeader.get(targetLeaderId) ?? [])) {
                // The member's row mounts on the next pass; keep the target until then.
                const setOverrides = isFiltering ? setFilterMemberListOverrides : setMemberListOverrides
                setOverrides(prev => new Map(prev).set(targetLeaderId, true))
                return
            }
            if (globalPinnedSessions.some((session) => session.id === targetLeaderId)) {
                if (!target.pending) quickUnpinFocusRef.current = null
                return
            }
        }

        const inRunning = [...runningSessions.jobs, ...runningSessions.working, ...runningSessions.pending]
            .some((session) => session.id === revealId)
        if (inRunning) {
            if (runningSectionCollapsed && !isFiltering) {
                setRunningSectionCollapsed(false)
                return
            }
            if (!target.pending) quickUnpinFocusRef.current = null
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
                let neededLimit = targetIndex + 1
                for (let i = targetIndex + 1; i < targetGroup.sessions.length; i += 1) {
                    const s = targetGroup.sessions[i]!
                    if (s.id === folderSelectedId || (s.active && s.pendingRequestsCount > 0) || rowHasWaitingMember(s) || rowPreviewIsUnread?.(s)) {
                        neededLimit += 1
                    }
                }
                setSessionVisibleCounts((prev) => {
                    if (neededLimit <= (prev.get(targetGroup.key) ?? sessionPreviewLimit)) return prev
                    const next = new Map(prev)
                    next.set(targetGroup.key, Math.min(neededLimit, targetGroup.sessions.length))
                    return next
                })
            }
            if (!expanding && !target.pending) {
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
        globalPinnedSessions, runningSessions, groups, runningSectionCollapsed,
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
            for (const g of allGroups) {
                knownKeys.add(g.key)
                knownKeys.add(`sessions::${g.key}`)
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
    }, [allGroups])

    // Clean up reveal caps for groups that no longer exist.
    useEffect(() => {
        setSessionVisibleCounts(prev => {
            if (prev.size === 0) return prev
            const knownKeys = new Set(allGroups.map(g => g.key))
            const next = new Map(prev)
            let changed = false
            for (const key of next.keys()) {
                if (!knownKeys.has(key)) {
                    next.delete(key)
                    changed = true
                }
            }
            return changed ? next : prev
        })
    }, [allGroups])

    // The search control unmounts when the list empties; reset the expansion so
    // it cannot suppress header actions (or re-expand on its own when sessions
    // return) while no search control is rendered.
    const showSearch = props.sessions.length > 0
    useEffect(() => {
        if (!showSearch) setSearchExpanded(false)
    }, [showSearch])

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
        setToolbarChrome((previous) => (
            previous.morePx === morePx && previous.gapPx === gapPx
                ? previous
                : { morePx, gapPx }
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
    useTransientScrollbar(scrollContainerRef, 'left')
    const [pullState, setPullState] = useState<PullToRefreshState>('idle')
    const pullStateRef = useRef<PullToRefreshState>('idle')
    const [isRefreshing, setIsRefreshing] = useState(false)
    const isRefreshingRef = useRef(false)
    const onRefreshRef = useRef(props.onRefresh)
    const scratchlistFilterEnabledRef = useRef(showScratchlistOnly)
    const refetchScratchlistSessionIdsRef = useRef(refetchScratchlistSessionIds)
    useEffect(() => {
        onRefreshRef.current = props.onRefresh
        scratchlistFilterEnabledRef.current = showScratchlistOnly
        refetchScratchlistSessionIdsRef.current = refetchScratchlistSessionIds
    }, [props.onRefresh, refetchScratchlistSessionIds, showScratchlistOnly])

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
            const refreshes = [Promise.resolve(onRefreshRef.current())]
            if (scratchlistFilterEnabledRef.current) {
                refreshes.push(refetchScratchlistSessionIdsRef.current())
            }
            void Promise.all(refreshes).finally(() => {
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

    return (
        <div ref={sessionListRef} className="flex min-h-0 w-full flex-1 flex-col">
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
                    className="@container flex min-w-0 w-full flex-nowrap items-center gap-1 px-2 py-1"
                >
                    {showSearch ? (
                        <SessionListSearch
                            searchRef={setSearchNode}
                            value={searchQuery}
                            onChange={setSearchQuery}
                            expanded={searchExpanded}
                            onExpandedChange={setSearchExpanded}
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
                                // Prefer the flex allocation. It tracks the row, not the
                                // icons already on it. If they all fit, More is empty.
                                const allocated = headerActionsRef.current?.clientWidth ?? 0
                                const gutter = allocated > 0
                                    ? allocated
                                    : headerRowWidth > 0
                                        ? headerRowWidth
                                        : 0
                                const budget = gutter > 0
                                    ? gutter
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
                />
            ) : singleMachineItem ? (
                <MachineSummaryRow machine={singleMachineItem} />
            ) : null}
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
            <div ref={scrollContainerRef} className="app-scroll-y session-list-scrollbar-left scrollbar-auto-hide min-h-0 flex-1">
            <QuickUnpinFocusContext.Provider value={quickUnpinFocusRef}>
            <SessionListScrollAnchor sessions={props.sessions} reopeningIds={reopeningIds} className="mx-auto flex w-full max-w-content flex-col gap-1 pl-1.5 pr-2 pb-2">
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
                    <div role="alert" className="flex flex-col items-center gap-2 px-4 py-8 text-center text-sm text-[var(--app-hint)]">
                        {t('sessions.filter.error')}
                        <button
                            type="button"
                            onClick={() => { void refetchScratchlistSessionIds() }}
                            className="rounded-md px-2 py-1 text-[var(--app-link)] hover:bg-[var(--app-subtle-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)]"
                        >
                            {t('sessions.filter.retry')}
                        </button>
                    </div>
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

                {props.sessions.length > 0 && !contentSearchLoading && !contentSearchError && !contentSearchHasIncompleteResults && !isScratchlistStatusLoading && !scratchlistStatusError && (isFiltering || activeMachineFilter !== null || listView.status !== 'all' || listView.unreadOnly) && groups.length === 0 && runningSessionTotal === 0 && globalPinnedSessions.length === 0 ? (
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
                    <div key="pinned-section">
                        <div
                            className="group/pinned flex min-w-0 w-full select-none cursor-pointer items-center gap-1.5 rounded-lg px-2 py-1.5 transition-colors hover:bg-[var(--app-secondary-bg)]"
                            role="button"
                            tabIndex={0}
                            aria-expanded={!pinnedSectionCollapsed || isFiltering}
                            onClick={() => setPinnedSectionCollapsed((value) => !value)}
                            onKeyDown={(event) => {
                                if (event.key === 'Enter' || event.key === ' ') {
                                    event.preventDefault()
                                    setPinnedSectionCollapsed((value) => !value)
                                }
                            }}
                            title={t('sessions.pinnedSection')}
                        >
                            <ChevronIcon className="h-3 w-3 shrink-0 text-[var(--app-hint)]/70" collapsed={pinnedSectionCollapsed && !isFiltering} />
                            <PinnedSectionIcon className="h-3.5 w-3.5 shrink-0 text-[var(--app-hint)]" />
                            <span className="min-w-0 flex-1 truncate text-xs font-semibold text-[var(--app-fg)]">
                                {t('sessions.pinnedSection')}
                            </span>
                            <span className="shrink-0 text-[11px] tabular-nums text-[var(--app-hint)]/80">
                                {globalPinnedSessions.length}
                            </span>
                        </div>
                        <CollapsiblePanel open={!pinnedSectionCollapsed || isFiltering}>
                                <div className="flex flex-col gap-0.5 py-1">
                                    {globalPinnedSessions.map((s) => (
                                        <Fragment key={s.id}>
                                        <SessionItem
                                            onRequestDelete={setDeleteTarget}
                                            session={s}
                                            onSelect={props.onSelect}
                                            reopenFeedback={reopenFeedbackById.get(s.id)}
                                            onReopenFeedback={setReopenFeedback}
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
                    collapsed: runningSectionCollapsed,
                    onToggle: () => setRunningSectionCollapsed((value) => !value),
                    pulse: true,
                    count: runningSessionTotal,
                    bucketKeys: ['jobs', 'working', 'pending'],
                })}
                {groups.map(renderDirectoryGroup)}
                {actionOnlyGroups.map(renderActionOnlyGroupHeader)}
            </SessionListScrollAnchor>
            </QuickUnpinFocusContext.Provider>
            </div>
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
}
