import { useEffect, useState } from 'react'
import type { AgentQuotaAccount, AgentQuotaBucket, AgentQuotasResponse } from '@hapi/protocol/apiTypes'
import * as Popover from '@radix-ui/react-popover'
import { useQuery } from '@tanstack/react-query'
import { useAppContext } from '@/lib/app-context'
import { queryKeys } from '@/lib/query-keys'
import { useTranslation } from '@/lib/use-translation'

const QUOTA_REFRESH_INTERVAL_MS = 120_000
const COUNTDOWN_TICK_MS = 30_000
const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

const WINDOW_SHORT_LABELS: Record<string, string> = {
    '5h': '5h',
    weekly: '7d',
    billing: 'Plan'
}

const WINDOW_ORDER = Object.keys(WINDOW_SHORT_LABELS)

const AGY_MODEL_STOP_WORDS = new Set([
    'default', 'model', 'models', 'pro', 'flash', 'mini', 'nano', 'ultra',
    'low', 'medium', 'high', 'xhigh', 'max', 'thinking', 'preview', 'exp',
    'latest', 'oss', 'and', 'the'
])

type AgyQuotaGroup = {
    group: string
    buckets: AgentQuotaBucket[]
    chipBuckets: AgentQuotaBucket[]
}

function orderWindowBuckets(buckets: readonly AgentQuotaBucket[]): AgentQuotaBucket[] {
    return WINDOW_ORDER.flatMap((window) => {
        const bucket = buckets.find((entry) => entry.window === window)
        return bucket ? [bucket] : []
    })
}

function orderGroupBucketsForPopover(buckets: readonly AgentQuotaBucket[]): AgentQuotaBucket[] {
    const ordered = orderWindowBuckets(buckets)
    const seen = new Set(ordered)
    return [...ordered, ...buckets.filter((bucket) => !seen.has(bucket))]
}

function collectAgyQuotaGroups(buckets: readonly AgentQuotaBucket[]): AgyQuotaGroup[] {
    const byGroup = new Map<string, AgentQuotaBucket[]>()
    for (const bucket of buckets) {
        const group = bucket.group?.trim()
        if (!group) continue
        const existing = byGroup.get(group)
        if (existing) {
            existing.push(bucket)
        } else {
            byGroup.set(group, [bucket])
        }
    }
    const groups: AgyQuotaGroup[] = []
    for (const [group, groupBuckets] of byGroup) {
        const chipBuckets = orderWindowBuckets(groupBuckets)
        if (chipBuckets.length > 0) {
            groups.push({ group, buckets: groupBuckets, chipBuckets })
        }
    }
    return groups
}

function hasBucketIdPrefix(buckets: readonly AgentQuotaBucket[], prefix: string): boolean {
    return buckets.some((bucket) => {
        const id = bucket.id.toLowerCase()
        return id === prefix || id.startsWith(`${prefix}-`) || id.startsWith(`${prefix}_`)
    })
}

function pickAgyQuotaGroup(groups: readonly AgyQuotaGroup[], model: string | null | undefined): AgyQuotaGroup | null {
    if (groups.length === 0) return null
    const normalized = model?.trim().toLowerCase()
    if (!normalized || normalized === 'default') return groups[0]

    const isClaude = normalized.includes('claude')
    const isGpt = normalized.includes('gpt') || /^o[134](?:[-_]|$)/.test(normalized) || normalized.includes('openai')
    const isGemini = normalized.includes('gemini') || normalized.includes('orchestrator')

    // Pass 1: explicit family match against group name or specific bucket id prefix.
    if (isClaude) {
        const direct = groups.find((entry) =>
            entry.group.toLowerCase().includes('claude') || hasBucketIdPrefix(entry.buckets, 'claude')
        )
        if (direct) return direct
    }
    if (isGpt) {
        const direct = groups.find((entry) => {
            const lowerGroup = entry.group.toLowerCase()
            return lowerGroup.includes('gpt') || lowerGroup.includes('openai') || hasBucketIdPrefix(entry.buckets, 'gpt')
        })
        if (direct) return direct
    }
    if (isGemini) {
        const direct = groups.find((entry) =>
            entry.group.toLowerCase().includes('gemini') || hasBucketIdPrefix(entry.buckets, 'gemini')
        )
        if (direct) return direct
    }

    // Pass 2: third-party models share the `3p-*` bucket id in agy usage output.
    if (isClaude || isGpt) {
        const thirdParty = groups.find((entry) => hasBucketIdPrefix(entry.buckets, '3p'))
        if (thirdParty) return thirdParty
    }

    // Pass 3: generic token match for any future model families.
    const tokens = normalized
        .split(/[^a-z0-9]+/)
        .filter((token) => token.length >= 2 && !/^\d+$/.test(token) && !AGY_MODEL_STOP_WORDS.has(token))
    if (tokens.length > 0) {
        const tokenMatch = groups.find((entry) => {
            const lowerGroup = entry.group.toLowerCase()
            return tokens.some((token) => lowerGroup.includes(token) || hasBucketIdPrefix(entry.buckets, token))
        })
        if (tokenMatch) return tokenMatch
    }

    return groups[0]
}

type ComposerQuotaSelection = {
    chipBuckets: AgentQuotaBucket[]
    popoverBuckets: AgentQuotaBucket[]
    activeGroup: string | null
    planLabel: string | null
    creditsLabel: string | null
}

function selectComposerQuotaDetails(
    response: AgentQuotasResponse | undefined,
    agentFlavor: string | null | undefined,
    model?: string | null
): ComposerQuotaSelection {
    const empty: ComposerQuotaSelection = {
        chipBuckets: [],
        popoverBuckets: [],
        activeGroup: null,
        planLabel: null,
        creditsLabel: null
    }
    if (!response || !agentFlavor) return empty
    const account: AgentQuotaAccount | undefined = response.accounts.find((entry) => entry.agent === agentFlavor)
    if (!account || account.status !== 'ok') return empty

    const ungrouped = orderWindowBuckets(account.buckets.filter((entry) => !entry.group))
    if (ungrouped.length > 0 || agentFlavor !== 'agy') {
        return {
            chipBuckets: ungrouped,
            popoverBuckets: ungrouped,
            activeGroup: null,
            planLabel: account.planLabel ?? null,
            creditsLabel: account.creditsLabel ?? null
        }
    }

    const groups = collectAgyQuotaGroups(account.buckets)
    const active = pickAgyQuotaGroup(groups, model)
    if (!active) return empty

    const orderedGroups = [active, ...groups.filter((entry) => entry.group !== active.group)]
    return {
        chipBuckets: active.chipBuckets,
        popoverBuckets: orderedGroups.flatMap((entry) => orderGroupBucketsForPopover(entry.buckets)),
        activeGroup: active.group,
        planLabel: account.planLabel ?? null,
        creditsLabel: account.creditsLabel ?? null
    }
}

/**
 * The quota windows shown on the composer chip: ungrouped 5h / weekly / billing
 * windows for account-wide providers, or the active model group's windows for agy.
 */
export function selectComposerQuotaBuckets(
    response: AgentQuotasResponse | undefined,
    agentFlavor: string | null | undefined,
    model?: string | null
): AgentQuotaBucket[] {
    return selectComposerQuotaDetails(response, agentFlavor, model).chipBuckets
}

/** The two most significant units of a duration: days+hours, hours+minutes, or minutes. */
function durationParts(ms: number): Array<{ unit: 'day' | 'hour' | 'minute'; value: number }> {
    const totalMinutes = Math.max(1, Math.ceil(ms / MINUTE_MS))
    const days = Math.floor(totalMinutes / (DAY_MS / MINUTE_MS))
    const hours = Math.floor((totalMinutes % (DAY_MS / MINUTE_MS)) / 60)
    const minutes = totalMinutes % 60
    const parts = days > 0
        ? [{ unit: 'day' as const, value: days }, { unit: 'hour' as const, value: hours }]
        : hours > 0
            ? [{ unit: 'hour' as const, value: hours }, { unit: 'minute' as const, value: minutes }]
            : [{ unit: 'minute' as const, value: minutes }]
    return parts.filter((part, index) => index === 0 || part.value > 0)
}

/** Compact countdown for the status chip, e.g. `2d14h`, `2h13m`, `35m`. */
export function formatCompactCountdown(ms: number): string {
    const suffix = { day: 'd', hour: 'h', minute: 'm' } as const
    return durationParts(ms).map((part) => `${part.value}${suffix[part.unit]}`).join('')
}

/** Localized countdown for the popover, e.g. `2天14小时`, `2 days 14 hours`. */
export function formatLongCountdown(ms: number, locale: string): string {
    const separator = locale.startsWith('zh') ? '' : ' '
    return durationParts(ms)
        .map((part) => new Intl.NumberFormat(locale, { style: 'unit', unit: part.unit, unitDisplay: 'long' }).format(part.value))
        .join(separator)
}

function quotaToneClass(remainingPercent: number): string {
    if (remainingPercent <= 5) return 'text-red-500'
    if (remainingPercent <= 20) return 'text-amber-500'
    return 'text-[var(--app-hint)]'
}

function quotaBarClass(remainingPercent: number): string {
    if (remainingPercent <= 5) return 'bg-red-500'
    if (remainingPercent <= 20) return 'bg-amber-500'
    return 'bg-[var(--app-link)]'
}

function formatResetTime(timestampMs: number): string {
    return new Intl.DateTimeFormat(undefined, {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
    }).format(new Date(timestampMs))
}

function useNow(intervalMs: number): number {
    const [now, setNow] = useState(() => Date.now())
    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), intervalMs)
        return () => clearInterval(timer)
    }, [intervalMs])
    return now
}

/** The model that decides which quota group applies: the chosen one, else the one in use. */
export function resolveQuotaModel(model: string | null | undefined, contextModel: string | null | undefined) {
    const trimmed = model?.trim()
    return trimmed && trimmed.toLowerCase() !== 'default' ? trimmed : contextModel
}

/** Plan quotas of one machine; the status chip and the schedule picker share this query. */
export function useMachineAgentQuotas(machineId: string, options?: { refetchOnMount?: 'always' }) {
    const { api } = useAppContext()
    return useQuery({
        queryKey: queryKeys.machineAgentQuotas(machineId),
        queryFn: async () => await api.getMachineAgentQuotas(machineId),
        staleTime: 60_000,
        refetchInterval: QUOTA_REFRESH_INTERVAL_MS,
        refetchOnMount: options?.refetchOnMount ?? true,
        retry: false
    })
}

/** Compact plan-quota readout (5h / 7d used + reset countdown) shown next to the context meter. */
export function AgentQuotaStatus(props: {
    machineId: string
    agentFlavor: string | null | undefined
    model?: string | null
}) {
    const { t, locale } = useTranslation()
    const now = useNow(COUNTDOWN_TICK_MS)
    const query = useMachineAgentQuotas(props.machineId)
    // A failed refetch keeps the previous data; hide it rather than show stale numbers.
    const selection = query.isError
        ? null
        : selectComposerQuotaDetails(query.data, props.agentFlavor, props.model)
    const buckets = selection?.chipBuckets ?? []
    if (!selection || buckets.length === 0) return null

    const parts = buckets.map((bucket) => {
        const head = `${WINDOW_SHORT_LABELS[bucket.window ?? '']} ${Math.round(bucket.usedPercent)}%`
        return {
            id: bucket.id,
            text: bucket.resetsAt && bucket.resetsAt > now
                ? `${head} (${formatCompactCountdown(bucket.resetsAt - now)})`
                : head
        }
    })
    const summary = parts.map((part) => part.text).join(' · ')
    const minRemaining = Math.min(...buckets.map((bucket) => bucket.remainingPercent))
    const showAccountBadges = props.agentFlavor === 'agy' && Boolean(selection.planLabel || selection.creditsLabel)

    return (
        <Popover.Root>
            <Popover.Trigger asChild>
                <button
                    type="button"
                    aria-label={summary}
                    title={selection.activeGroup ?? undefined}
                    className={`min-w-0 shrink-[1000] cursor-pointer overflow-x-clip text-ellipsis whitespace-nowrap rounded-sm bg-transparent p-0 text-[10px] leading-4 outline-none focus-visible:ring-1 focus-visible:ring-[var(--app-link)] ${quotaToneClass(minRemaining)}`}
                >
                    {/* When the row is too narrow this chip absorbs the shrinking (flex-shrink 1000 vs the
                        context meter's 1), so the context label keeps its width instead of painting over
                        the chip. overflow-x: clip (not hidden) cuts the chip's own text without turning it
                        into a scroll container, which would move its baseline. */}
                    {/* On sm+ the context meter is an inline-flex whose baseline is its bar's bottom edge;
                        a zero-width bar of the same height gives this chip the same baseline. */}
                    <span className="sm:inline-flex sm:items-center">
                        <span aria-hidden="true" className="hidden h-1 w-0 sm:block" />
                        {/* Narrow status bars only have room for the first (5h) window; the rest stay in the popover. */}
                        {parts.map((part, index) => (
                            <span key={part.id} className={index === 0 ? undefined : 'hidden sm:inline'}>
                                {index === 0 ? part.text : `\u00a0·\u00a0${part.text}`}
                            </span>
                        ))}
                    </span>
                </button>
            </Popover.Trigger>
            <Popover.Portal>
                <Popover.Content
                    side="top"
                    align="start"
                    sideOffset={6}
                    collisionPadding={8}
                    className="z-50 w-[min(18rem,calc(100vw-1rem))] rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] px-3 py-2 shadow-lg"
                >
                    <div className="flex flex-col gap-3 text-xs leading-tight text-[var(--app-fg)]">
                        {showAccountBadges ? (
                            <div className="flex flex-wrap items-center gap-1.5">
                                {selection.planLabel ? (
                                    <span className="rounded-full border border-[var(--app-border)] bg-[var(--app-subtle-bg)] px-2 py-0.5 text-[11px] font-medium text-[var(--app-fg)]">
                                        {selection.planLabel}
                                    </span>
                                ) : null}
                                {selection.creditsLabel ? (
                                    <span className="rounded-full bg-[var(--app-subtle-bg)] px-2 py-0.5 text-[11px] text-[var(--app-link)]">
                                        {selection.creditsLabel}
                                    </span>
                                ) : null}
                            </div>
                        ) : null}
                        {selection.popoverBuckets.map((bucket, index) => {
                            const prevGroup = index > 0 ? selection.popoverBuckets[index - 1]?.group : undefined
                            const startsNewGroup = index > 0 && Boolean(bucket.group) && bucket.group !== prevGroup
                            return (
                                <div
                                    key={bucket.id}
                                    className={`flex flex-col gap-1${startsNewGroup ? ' border-t border-[var(--app-divider)] pt-2.5' : ''}`}
                                >
                                    <div className="flex items-baseline justify-between gap-2">
                                        <span className="font-medium">{bucket.label}</span>
                                        <span className="text-[var(--app-hint)]">
                                            {t('settings.usage.quotas.used', { used: String(Math.round(bucket.usedPercent)) })}
                                        </span>
                                    </div>
                                    <div className="h-1.5 overflow-hidden rounded-full bg-[var(--app-subtle-bg)]">
                                        <div
                                            className={`h-full rounded-full ${quotaBarClass(bucket.remainingPercent)}`}
                                            style={{ width: `${Math.max(0, Math.min(100, bucket.usedPercent))}%` }}
                                        />
                                    </div>
                                    {bucket.resetsAt ? (
                                        <span className="text-[11px] text-[var(--app-hint)]">
                                            {bucket.resetsAt > now
                                                ? t('settings.usage.quotas.resetsIn', { time: formatLongCountdown(bucket.resetsAt - now, locale) })
                                                : t('settings.usage.quotas.resetsSoon')}
                                            {' · '}
                                            {formatResetTime(bucket.resetsAt)}
                                        </span>
                                    ) : null}
                                </div>
                            )
                        })}
                    </div>
                </Popover.Content>
            </Popover.Portal>
        </Popover.Root>
    )
}
