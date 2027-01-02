import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import type { AgentQuotaBucket, AgentQuotasResponse } from '@hapi/protocol/apiTypes'
import { useAppContext } from '@/lib/app-context'
import { formatShortScheduledTime } from '@/lib/scheduledTime'
import { useTranslation } from '@/lib/use-translation'
import { selectComposerQuotaBuckets } from './AgentQuotaStatus'

/** The send time the user chose, as epoch-ms. It is fixed when picked. */
export type PendingSchedule = { type: 'absolute'; ms: number }

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS

/**
 * When the limit that matters next resets: the last reset among used-up windows,
 * or the next reset when none is used up. Null when that time is not known.
 */
export function nextLimitResetAt(buckets: readonly AgentQuotaBucket[], now: number): number | null {
    const current = buckets.filter((bucket) => bucket.resetsAt == null || bucket.resetsAt > now)
    const usedUp = current.filter((bucket) => bucket.remainingPercent <= 0)
    if (usedUp.length > 0) {
        return usedUp.some((bucket) => bucket.resetsAt == null)
            ? null
            : Math.max(...usedUp.map((bucket) => bucket.resetsAt!))
    }
    const resets = current.flatMap((bucket) => bucket.resetsAt ?? [])
    return resets.length > 0 ? Math.min(...resets) : null
}

/** 1 to 5 minutes, so sessions waiting for the same reset do not all send at once. */
function randomResetDelay(): number {
    return MINUTE_MS + Math.random() * 4 * MINUTE_MS
}

/** Format for a datetime-local value: YYYY-MM-DDTHH:mm in local time. */
function toDatetimeLocal(ms: number): string {
    const date = new Date(ms)
    const pad = (n: number) => String(n).padStart(2, '0')
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** The full hour closest to one hour from now. */
function defaultCustomTime(now: number): string {
    const date = new Date(now + 1.5 * HOUR_MS)
    date.setMinutes(0, 0, 0)
    return toDatetimeLocal(date.getTime())
}

/** Validate a specific datetime (epoch ms) against now.
 * Returns null if valid, or a translation key string if invalid.
 *
 * A 30-second grace period is allowed for values slightly in the past:
 * datetime-local inputs have minute resolution, so the selected minute can
 * become "in the past" by the time the user clicks Submit.  This avoids a
 * frustrating stale-invalid UX with no visible error cause. */
export function validateSpecificDatetime(
    value: number,
    now: number
): 'scheduleErrorPast' | 'scheduleErrorTooFar' | null {
    const GRACE_MS = 30_000 // 30 seconds
    if (value < now - GRACE_MS) return 'scheduleErrorPast'
    const maxFuture = now + 7 * 24 * 60 * 60 * 1000
    if (value > maxFuture) return 'scheduleErrorTooFar'
    return null
}

type RectLike = Pick<DOMRect, 'top' | 'right' | 'bottom' | 'left'>

export type SchedulePickerViewport = {
    width: number
    height: number
    offsetTop?: number
    offsetLeft?: number
}

export type SchedulePickerPlacement = {
    top: number
    left: number
    maxHeight: number
    placement: 'above' | 'below'
}

function clamp(value: number, min: number, max: number): number {
    return Math.min(Math.max(value, min), max)
}

export function computeSchedulePickerPlacement(params: {
    anchor: RectLike
    panelWidth: number
    panelHeight: number
    viewport: SchedulePickerViewport
    margin?: number
    gap?: number
}): SchedulePickerPlacement {
    const margin = params.margin ?? 8
    const gap = params.gap ?? 8
    const viewportLeft = params.viewport.offsetLeft ?? 0
    const viewportTop = params.viewport.offsetTop ?? 0
    const viewportRight = viewportLeft + params.viewport.width
    const viewportBottom = viewportTop + params.viewport.height

    const panelWidth = Math.min(params.panelWidth, Math.max(0, params.viewport.width - margin * 2))
    const minLeft = viewportLeft + margin
    const maxLeft = viewportRight - panelWidth - margin
    const left = clamp(params.anchor.left, minLeft, Math.max(minLeft, maxLeft))

    const spaceAbove = params.anchor.top - gap - (viewportTop + margin)
    const spaceBelow = viewportBottom - margin - (params.anchor.bottom + gap)
    const fitsAbove = params.panelHeight <= spaceAbove
    const fitsBelow = params.panelHeight <= spaceBelow

    if (fitsAbove || (!fitsBelow && spaceAbove >= spaceBelow)) {
        const maxHeight = Math.max(0, Math.min(params.panelHeight, spaceAbove))
        return {
            placement: 'above',
            top: Math.max(viewportTop + margin, params.anchor.top - gap - maxHeight),
            left,
            maxHeight,
        }
    }

    const maxHeight = Math.max(0, Math.min(params.panelHeight, spaceBelow))
    return {
        placement: 'below',
        top: params.anchor.bottom + gap,
        left,
        maxHeight,
    }
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

// The agents whose quota the CLI reads (getAgentQuotasResponse).
const AGENTS_WITH_QUOTA = ['claude', 'codex', 'agy', 'cursor']

export type ScheduleQuotaSource = {
    machineId: string
    agentFlavor: string | null | undefined
    model?: string | null
}

/** The limits that can stop this session. Claude's model-specific weekly limits count only for that model. */
function selectResetBuckets(response: AgentQuotasResponse, { agentFlavor, model }: ScheduleQuotaSource): AgentQuotaBucket[] {
    if (agentFlavor !== 'claude') return selectComposerQuotaBuckets(response, agentFlavor, model)
    const account = response.accounts.find((entry) => entry.agent === 'claude' && entry.status === 'ok')
    return account?.buckets.filter((bucket) => {
        if (bucket.window !== '5h' && bucket.window !== 'weekly') return false
        const limitModel = bucket.id.split('claude-seven_day_')[1]
        return !limitModel || model?.includes(limitModel)
    }) ?? []
}

function LimitResetOption(props: { source: ScheduleQuotaSource; onPick: (ms: number) => void }) {
    const { api } = useAppContext()
    const { t } = useTranslation()
    const { machineId } = props.source
    // Each opening reads for itself. A shared query could return a reading from before a limit was hit.
    const [reading, setReading] = useState<AgentQuotasResponse | 'loading' | 'failed'>('loading')
    useEffect(() => {
        let current = true
        api.getMachineAgentQuotas(machineId).then(
            (response) => { if (current) setReading(response) },
            () => { if (current) setReading('failed') }
        )
        return () => { current = false }
    }, [api, machineId])
    // Drawn once per opening, so the time on the button is the time that gets scheduled.
    const [delay] = useState(randomResetDelay)

    const now = Date.now()
    const resetAt = typeof reading === 'string' ? null : nextLimitResetAt(selectResetBuckets(reading, props.source), now)
    const sendAt = resetAt === null ? null : Math.round(resetAt + delay)
    if (reading !== 'loading' && (sendAt === null || validateSpecificDatetime(sendAt, now) !== null)) return null

    return (
        <button
            type="button"
            disabled={sendAt === null}
            onClick={() => { if (sendAt !== null) props.onPick(sendAt) }}
            className="flex w-full items-center justify-between gap-3 rounded-lg border border-[var(--app-border)] px-3 py-2 text-sm font-medium text-[var(--app-fg)] transition-colors hover:border-[var(--app-link)] hover:bg-[var(--app-secondary-bg)] disabled:pointer-events-none disabled:opacity-50"
        >
            <span>{t('composer.scheduleAfterReset')}</span>
            <span className="whitespace-nowrap text-[var(--app-hint)]">{sendAt === null ? '…' : formatShortScheduledTime(sendAt)}</span>
        </button>
    )
}

interface ScheduleTimePickerProps {
    /** Called with a PendingSchedule when user confirms a schedule selection. */
    onSchedule: (pending: PendingSchedule) => void
    /** Called when the panel should close without scheduling. */
    onClose: () => void
    /**
     * The anchor element (the clock button). Used to position the panel with
     * `position: fixed` so it escapes any `overflow: hidden` ancestor.
     */
    anchorRef: React.RefObject<HTMLButtonElement | null>
    /** Where to read the limit reset time; omitted when the session has no machine. */
    quotaSource?: ScheduleQuotaSource | null
}

export function ScheduleTimePicker({ onSchedule, onClose, anchorRef, quotaSource }: ScheduleTimePickerProps) {
    const { t } = useTranslation()
    const [specificValue, setSpecificValue] = useState(() => defaultCustomTime(Date.now()))
    const [specificError, setSpecificError] = useState<string | null>(null)
    const panelRef = useRef<HTMLDivElement>(null)
    const [pos, setPos] = useState<SchedulePickerPlacement | null>(null)
    const [isMobilePanel, setIsMobilePanel] = useState(false)
    const [isContentConstrained, setIsContentConstrained] = useState(false)

    // Compute fixed position and keep it inside the visual viewport. On mobile,
    // use a bottom panel instead of anchoring to the tiny toolbar button.
    useLayoutEffect(() => {
        function measure() {
            const anchor = anchorRef.current
            const panel = panelRef.current
            if (!anchor) return
            const mobile = window.matchMedia('(max-width: 640px), (pointer: coarse)').matches
            setIsMobilePanel(mobile)
            const fullHeight = (panel?.scrollHeight ?? 110) + 4
            if (mobile) {
                const viewportHeight = window.visualViewport?.height ?? window.innerHeight
                setIsContentConstrained(fullHeight > Math.min(viewportHeight * 0.85, viewportHeight - 24))
                setPos(null)
                return
            }
            const rect = anchor.getBoundingClientRect()
            const viewport = window.visualViewport
            const placement = computeSchedulePickerPlacement({
                anchor: rect,
                panelWidth: panel?.offsetWidth || 320,
                panelHeight: fullHeight,
                viewport: {
                    width: viewport?.width ?? window.innerWidth,
                    height: viewport?.height ?? window.innerHeight,
                    offsetLeft: viewport?.offsetLeft ?? 0,
                    offsetTop: viewport?.offsetTop ?? 0,
                },
            })
            setIsContentConstrained(placement.maxHeight < fullHeight)
            setPos(placement)
        }
        measure()
        // The reset option can appear after the quota request finishes.
        const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
        if (panelRef.current) observer?.observe(panelRef.current)
        window.addEventListener('resize', measure, { passive: true })
        window.addEventListener('scroll', measure, { passive: true, capture: true })
        window.visualViewport?.addEventListener('resize', measure, { passive: true })
        window.visualViewport?.addEventListener('scroll', measure, { passive: true })
        return () => {
            observer?.disconnect()
            window.removeEventListener('resize', measure)
            window.removeEventListener('scroll', measure, true)
            window.visualViewport?.removeEventListener('resize', measure)
            window.visualViewport?.removeEventListener('scroll', measure)
        }
    // anchorRef is a useRef object — stable identity, so this effect runs once on mount.
    }, [anchorRef])

    // Click-outside closes the panel.
    //
    // Anchor-button guard: the schedule button toggles open/closed via onClick.
    // pointerdown fires before click on the same gesture, so without this guard
    // a click on the anchor would (1) close the picker via the document listener,
    // then (2) reopen it via the button's onClick — making the button only able
    // to OPEN, never to close.  Skip pointerdown events whose target is inside
    // the anchor so the click handler is the sole toggle path.
    useEffect(() => {
        function handlePointerDown(e: PointerEvent) {
            const target = e.target as Node
            if (panelRef.current?.contains(target)) return
            if (anchorRef.current?.contains(target)) return
            onClose()
        }
        document.addEventListener('pointerdown', handlePointerDown)
        return () => document.removeEventListener('pointerdown', handlePointerDown)
    }, [onClose, anchorRef])

    const now = Date.now()
    const minDatetimeLocal = toDatetimeLocal(now + MINUTE_MS)
    const maxDatetimeLocal = toDatetimeLocal(now + 7 * 24 * HOUR_MS)

    const pick = (ms: number) => {
        // Check again on press: the panel may have been open for a while.
        const error = validateSpecificDatetime(ms, Date.now())
        if (error) {
            const errorKeyMap = {
                scheduleErrorPast: 'composer.scheduleErrorPast',
                scheduleErrorTooFar: 'composer.scheduleErrorTooFar',
            } as const
            setSpecificError(t(errorKeyMap[error]))
            return
        }
        onSchedule({ type: 'absolute', ms })
        onClose()
    }

    const handleSpecificSubmit = () => {
        const parsed = new Date(specificValue).getTime()
        if (!isNaN(parsed)) pick(parsed)
    }

    const handleSpecificChange = (value: string) => {
        setSpecificValue(value)
        if (specificError) setSpecificError(null)
    }

    const handleSpecificKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
        if (event.key !== 'Enter') return
        event.preventDefault()
        event.stopPropagation()
        handleSpecificSubmit()
    }

    return (
        <div
            ref={panelRef}
            role="dialog"
            aria-label={t('composer.scheduleSend')}
            style={
                isMobilePanel
                    ? { position: 'fixed' }
                    : pos
                    ? { position: 'fixed', top: pos.top, left: pos.left, maxHeight: pos.maxHeight }
                    : { position: 'fixed', visibility: 'hidden' }
            }
            className={
                isMobilePanel
                    ? `z-50 box-border max-h-[min(85dvh,calc(var(--app-viewport-height,100dvh)-24px))] ${isContentConstrained ? 'overflow-y-auto' : 'overflow-y-visible'} rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] shadow-lg fixed inset-x-3 bottom-[calc(env(safe-area-inset-bottom)+12px)] sm:left-1/2 sm:right-auto sm:w-80 sm:-translate-x-1/2`
                    : `z-50 box-border w-80 max-w-[calc(100vw-16px)] ${isContentConstrained ? 'overflow-y-auto' : 'overflow-y-visible'} rounded-xl border border-[var(--app-border)] bg-[var(--app-bg)] shadow-lg`
            }
            onPointerDown={(e) => e.stopPropagation()}
        >
            <div className="flex flex-col gap-2 p-3">
                {quotaSource && AGENTS_WITH_QUOTA.includes(quotaSource.agentFlavor ?? '')
                    ? <LimitResetOption source={quotaSource} onPick={pick} />
                    : null}
                <div className="flex gap-2">
                    <input
                        type="datetime-local"
                        aria-label={t('composer.scheduleCustomTime')}
                        value={specificValue}
                        min={minDatetimeLocal}
                        max={maxDatetimeLocal}
                        onChange={(e) => handleSpecificChange(e.target.value)}
                        onKeyDown={handleSpecificKeyDown}
                        className="min-w-0 flex-1 rounded-lg border border-[var(--app-border)] bg-[var(--app-bg)] px-3 py-2 text-sm text-[var(--app-fg)] focus:outline-none focus:ring-1 focus:ring-[var(--app-link)]"
                    />
                    <button
                        type="button"
                        disabled={!specificValue}
                        onClick={handleSpecificSubmit}
                        className="shrink-0 rounded-lg bg-blue-500 px-3 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-600 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                        {t('composer.scheduleConfirm')}
                    </button>
                </div>
                {specificError ? <p className="text-xs text-red-500">{specificError}</p> : null}
            </div>
        </div>
    )
}
