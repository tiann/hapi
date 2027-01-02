import {
    getCodexCollaborationModeLabel,
    getCopilotAgentModeLabel,
    getPermissionModeLabel,
    getPermissionModeTone,
    getLaunchablePermissionModesForFlavor,
    isPermissionModeAllowedForFlavor
} from '@hapi/protocol'
import type { PermissionModeTone } from '@hapi/protocol'
import * as Popover from '@radix-ui/react-popover'
import { useEffect, useMemo, useState } from 'react'
import type { CodexQuestionSubmission } from '@/components/ToolCard/CodexQuestionSubmission'
import type { AgentState, CodexCollaborationMode, PermissionMode } from '@/types/api'
import type { ConversationStatus } from '@/realtime/types'
import { getContextBudgetTokens } from '@/chat/modelConfig'
import { useHubClock } from '@/lib/app-context'
import { ELAPSED, formatWorkingElapsed } from '@/chat/workingLabel'
import {
    formatReasoningLabel,
    formatCompactReasoningLabel,
    getReasoningEffortForFlavor,
    shouldShowReasoningStatusLabel
} from '@/lib/codexStatusLabels'
import { isFastServiceTier } from './codexFastMode'
import { AgentQuotaStatus } from './AgentQuotaStatus'
import { useTranslation } from '@/lib/use-translation'
import { useSessionHeaderMetadata } from '@/hooks/useSessionHeaderMetadata'
import {
    getPendingRequestDetail,
    getPendingRequestEntries,
    getPendingRequestStatusText,
    type PendingRequestEntry
} from '@/lib/pendingRequests'

const PERMISSION_TONE_CLASSES: Record<PermissionModeTone, string> = {
    neutral: 'text-[var(--app-hint)]',
    info: 'text-blue-500',
    warning: 'text-amber-500',
    danger: 'text-red-500'
}

const CONTEXT_WARNING_THRESHOLD_PERCENT = 70
const CONTEXT_DANGER_THRESHOLD_PERCENT = 90

function getConnectionStatus(
    active: boolean,
    thinking: boolean,
    pendingRequests: readonly PendingRequestEntry[],
    waitingForAgent: boolean,
    voiceStatus: ConversationStatus | undefined,
    backgroundTaskCount: number,
    t: (key: string) => string
): { text: string; color: string; dotColor: string; isPulsing: boolean; hasPendingRequests: boolean; isWorking?: boolean } {
    // Voice connecting takes priority
    if (voiceStatus === 'connecting') {
        return {
            text: t('voice.connecting'),
            color: 'text-[#007AFF]',
            dotColor: 'bg-[#007AFF]',
            isPulsing: true,
            hasPendingRequests: false
        }
    }

    if (!active) {
        return {
            text: t('misc.offline'),
            color: 'text-[#999]',
            dotColor: 'bg-[#999]',
            isPulsing: false,
            hasPendingRequests: false
        }
    }

    if (waitingForAgent) {
        return {
            text: t('tool.answerSentWaiting'),
            color: 'text-[#007AFF]',
            dotColor: 'bg-[#007AFF]',
            isPulsing: true,
            hasPendingRequests: false
        }
    }

    const pendingText = getPendingRequestStatusText(pendingRequests, t)
    if (pendingText) {
        return {
            text: pendingText,
            color: 'text-[var(--app-badge-warning-text)]',
            dotColor: 'bg-[var(--app-badge-warning-text)]',
            isPulsing: true,
            hasPendingRequests: true
        }
    }

    if (thinking) {
        return {
            text: '',
            color: 'text-[#007AFF]',
            dotColor: 'bg-[#007AFF]',
            isPulsing: true,
            hasPendingRequests: false,
            isWorking: true
        }
    }

    if (backgroundTaskCount > 0) {
        return {
            text: `${backgroundTaskCount} background task${backgroundTaskCount > 1 ? 's' : ''} running`,
            color: 'text-[#007AFF]',
            dotColor: 'bg-[#007AFF]',
            isPulsing: true,
            hasPendingRequests: false
        }
    }

    return {
        text: t('misc.online'),
        color: 'text-[#34C759]',
        dotColor: 'bg-[#34C759]',
        isPulsing: false,
        hasPendingRequests: false
    }
}

export function getContextWarning(contextSize: number, maxContextSize: number): { color: string } {
    const percentageUsed = (contextSize / maxContextSize) * 100

    if (percentageUsed >= CONTEXT_DANGER_THRESHOLD_PERCENT) {
        return { color: 'text-red-500' }
    } else if (percentageUsed >= CONTEXT_WARNING_THRESHOLD_PERCENT) {
        return { color: 'text-amber-500' }
    } else {
        return { color: 'text-[var(--app-hint)]' }
    }
}

function formatTokenCount(value: number): string {
    if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
    if (value >= 1_000) return `${Math.round(value / 1_000)}k`
    return String(value)
}

function getContextPercentages(contextSize: number, maxContextSize: number): {
    usedPercentage: number
    remainingPercentage: number
} {
    const usedPercentage = Math.min(100, Math.max(0, Math.round((contextSize / maxContextSize) * 100)))
    return { usedPercentage, remainingPercentage: 100 - usedPercentage }
}

export function formatContextUsageLabel(contextSize: number, maxContextSize: number | null | undefined): string {
    if (!maxContextSize) return `${formatTokenCount(contextSize)} used`
    const { usedPercentage } = getContextPercentages(contextSize, maxContextSize)
    return `${usedPercentage}% · ${formatTokenCount(contextSize)} / ${formatTokenCount(maxContextSize)}`
}

export function formatCompactContextUsageLabel(contextSize: number, maxContextSize: number | null | undefined): string {
    if (!maxContextSize) return `ctx ${formatTokenCount(contextSize)}`
    const { remainingPercentage } = getContextPercentages(contextSize, maxContextSize)
    return `ctx ${formatTokenCount(maxContextSize)} (${remainingPercentage}% left)`
}

export function getContextUsageDetails(
    contextSize: number,
    maxContextSize: number | null | undefined,
    contextCacheRead: number | null | undefined
): {
    cacheRead: string | null
    used: string
    usedPercentage: number | null
    remaining: string | null
    remainingPercentage: number | null
} {
    if (!maxContextSize) {
        return {
            cacheRead: contextCacheRead && contextCacheRead > 0 ? formatTokenCount(contextCacheRead) : null,
            used: formatTokenCount(contextSize),
            usedPercentage: null,
            remaining: null,
            remainingPercentage: null
        }
    }

    const { usedPercentage, remainingPercentage } = getContextPercentages(contextSize, maxContextSize)
    return {
        cacheRead: contextCacheRead && contextCacheRead > 0 ? formatTokenCount(contextCacheRead) : null,
        used: formatTokenCount(contextSize),
        usedPercentage,
        remaining: formatTokenCount(Math.max(0, maxContextSize - contextSize)),
        remainingPercentage
    }
}

export function shouldShowCodexFastBadge(
    agentFlavor: string | null | undefined,
    serviceTier: string | null | undefined
): boolean {
    return agentFlavor === 'codex' && isFastServiceTier(serviceTier)
}

export type StatusBarInputTranslation = {
    enabled: boolean
    /** State comes from the hub-wide default, not a per-session choice. */
    fromDefault: boolean
    pending: boolean
    onToggle: () => void
}

function TranslateGlyph() {
    return (
        <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24"
            fill="none" stroke="currentColor" strokeWidth="2.2"
            strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="m5 8 6 6" />
            <path d="m4 14 6-6 2-3" />
            <path d="M2 5h12" />
            <path d="M7 2h1" />
            <path d="m22 22-5-10-5 10" />
            <path d="M14 18h6" />
        </svg>
    )
}

function InputTranslationChip(props: StatusBarInputTranslation) {
    const { t } = useTranslation()
    const title = props.enabled
        ? t(props.fromDefault ? 'composer.translate.onDefaultTitle' : 'composer.translate.onTitle')
        : t('composer.translate.offTitle')
    return (
        <button
            type="button"
            data-testid="composer-translate-toggle"
            aria-pressed={props.enabled}
            aria-label={title}
            title={title}
            disabled={props.pending}
            onClick={props.onToggle}
            className={`relative top-0.5 inline-flex shrink-0 cursor-pointer items-center gap-0.5 self-center rounded-sm bg-transparent p-0 text-xs leading-none outline-none focus-visible:ring-1 focus-visible:ring-[var(--app-link)] disabled:cursor-default disabled:opacity-60 ${
                props.enabled ? 'text-[var(--app-link)]' : 'text-[var(--app-hint)] opacity-70 hover:opacity-100'
            }`}
        >
            <TranslateGlyph />
            <span>EN</span>
        </button>
    )
}

/** Owns the one-second timer, so a tick re-renders only this text. */
function WorkingLabel(props: { label: string | null | undefined; startedAt: number | null | undefined }) {
    // `startedAt` is hub time, and a phone's clock can be off from it.
    const hubClock = useHubClock()
    const [now, setNow] = useState(() => hubClock?.now() ?? Date.now())
    // A model-generated title may itself mention the literal placeholder.
    const label = props.label ?? ''
    const marker = props.startedAt == null ? -1 : label.lastIndexOf(ELAPSED)
    const hasElapsed = marker >= 0
    const text = hasElapsed ? label.slice(0, marker) : label
    const afterElapsed = hasElapsed ? label.slice(marker + ELAPSED.length) : ''
    useEffect(() => {
        if (!hasElapsed) return
        const tick = () => setNow(hubClock?.now() ?? Date.now())
        tick()
        const timer = window.setInterval(tick, 1000)
        return () => window.clearInterval(timer)
    }, [hasElapsed, props.startedAt, hubClock])

    if (!text) return <span className="sr-only">Working</span>
    const word = hasElapsed && text.endsWith(' (') ? text.slice(0, -2) : text.trimEnd()
    return (
        <span className="flex whitespace-pre">
            <span className="max-w-[40vw] truncate sm:max-w-64" title={word}>{word}</span>
            {hasElapsed ? (
                <span className="shrink-0 tabular-nums">
                    {text.slice(word.length)}{formatWorkingElapsed(now - (props.startedAt ?? now))}{afterElapsed}
                </span>
            ) : null}
        </span>
    )
}

export function StatusBar(props: {
    inputTranslation?: StatusBarInputTranslation
    active: boolean
    /** Session machine; enables the plan-quota readout next to the context meter. */
    machineId?: string | null
    thinking: boolean
    agentState: AgentState | null | undefined
    /** What the agent's own terminal would show now; see getWorkingLabel. */
    workingLabel?: string | null
    activeTurnStartedAt?: number | null
    backgroundTaskCount?: number
    contextSize?: number
    contextCacheRead?: number
    contextWindow?: number | null
    /**
     * Model to use for the context-window fallback heuristic when
     * contextWindow is absent. Falls back to `model`. Callers pass the
     * usage-bearing message's own model here so local Claude sessions (whose
     * session.model is often null) still resolve a plausible window.
     */
    contextModel?: string | null
    model?: string | null
    modelReasoningEffort?: string | null
    effort?: string | null
    serviceTier?: string | null
    permissionMode?: PermissionMode
    collaborationMode?: CodexCollaborationMode
    copilotAgentMode?: import('@hapi/protocol').CopilotAgentMode
    agentFlavor?: string | null
    voiceStatus?: ConversationStatus
    pendingRequestReceipts?: ReadonlyMap<string, CodexQuestionSubmission['status']>
    onPendingRequestClick?: (requestId: string) => void
}) {
    const { t } = useTranslation()
    const { preferences: headerMetadata } = useSessionHeaderMetadata()
    const [pendingMenuOpen, setPendingMenuOpen] = useState(false)
    const pendingRequests = useMemo(
        () => getPendingRequestEntries(props.agentState?.requests),
        [props.agentState?.requests]
    )
    const actionableRequests = useMemo(
        () => props.pendingRequestReceipts?.size
            ? pendingRequests.filter(request => !props.pendingRequestReceipts?.has(request.id))
            : pendingRequests,
        [pendingRequests, props.pendingRequestReceipts]
    )
    const hasActionableShortcut = Boolean(props.onPendingRequestClick && actionableRequests.length > 0)
    const waitingForAgent = actionableRequests.length === 0
        && pendingRequests.some(request => props.pendingRequestReceipts?.get(request.id) === 'answered')
    const connectionStatus = useMemo(
        () => getConnectionStatus(props.active, props.thinking, actionableRequests, waitingForAgent, props.voiceStatus, props.backgroundTaskCount ?? 0, t),
        [props.active, props.thinking, actionableRequests, waitingForAgent, props.voiceStatus, props.backgroundTaskCount, t]
    )

    const contextHeuristicModel = props.contextModel ?? props.model
    const trimmedModel = props.model?.trim()
    const quotaModel = trimmedModel && trimmedModel.toLowerCase() !== 'default'
        ? trimmedModel
        : props.contextModel
    const contextWarning = useMemo(
        () => {
            if (props.contextSize === undefined) return null
            const maxContextSize = props.contextWindow ?? getContextBudgetTokens(contextHeuristicModel, props.agentFlavor)
            if (!maxContextSize) return null
            return getContextWarning(props.contextSize, maxContextSize)
        },
        [props.contextSize, props.contextWindow, contextHeuristicModel, props.agentFlavor]
    )
    const contextUsageLabel = useMemo(() => {
        if (props.contextSize === undefined) return null
        const maxContextSize = props.contextWindow ?? getContextBudgetTokens(contextHeuristicModel, props.agentFlavor)
        return formatContextUsageLabel(props.contextSize, maxContextSize)
    }, [props.contextSize, props.contextWindow, contextHeuristicModel, props.agentFlavor])
    const compactContextUsageLabel = useMemo(() => {
        if (props.contextSize === undefined) return null
        const maxContextSize = props.contextWindow ?? getContextBudgetTokens(contextHeuristicModel, props.agentFlavor)
        return formatCompactContextUsageLabel(props.contextSize, maxContextSize)
    }, [props.contextSize, props.contextWindow, contextHeuristicModel, props.agentFlavor])
    const contextUsageDetails = useMemo(() => {
        if (props.contextSize === undefined) return null
        const maxContextSize = props.contextWindow ?? getContextBudgetTokens(contextHeuristicModel, props.agentFlavor)
        return getContextUsageDetails(props.contextSize, maxContextSize, props.contextCacheRead)
    }, [props.contextSize, props.contextCacheRead, props.contextWindow, contextHeuristicModel, props.agentFlavor])
    const contextUsedPercentage = contextUsageDetails?.usedPercentage ?? null

    const permissionMode = props.permissionMode
    // Copilot always shows permission (including Default) so model=auto sessions
    // still surface the bottom-right mode chip. Other flavors keep Codex-style
    // "hide default" parity.
    const displayPermissionMode = permissionMode
        && (props.active
            ? isPermissionModeAllowedForFlavor(permissionMode, props.agentFlavor)
            // A resume starts with a launchable mode, so a session-only one is already off.
            : getLaunchablePermissionModesForFlavor(props.agentFlavor).includes(permissionMode))
        && (permissionMode !== 'default' || props.agentFlavor === 'copilot')
        ? permissionMode
        : null

    const permissionModeLabel = displayPermissionMode ? getPermissionModeLabel(displayPermissionMode) : null
    const permissionModeTone = displayPermissionMode ? getPermissionModeTone(displayPermissionMode) : null
    const permissionModeColor = permissionModeTone ? PERMISSION_TONE_CLASSES[permissionModeTone] : 'text-[var(--app-hint)]'
    const displayCollaborationMode = props.agentFlavor === 'codex' && props.collaborationMode === 'plan'
        ? props.collaborationMode
        : null
    const collaborationModeLabel = displayCollaborationMode
        ? getCodexCollaborationModeLabel(displayCollaborationMode)
        : null
    const displayCopilotAgentMode = props.agentFlavor === 'copilot'
        && props.copilotAgentMode
        && props.copilotAgentMode !== 'interactive'
        ? props.copilotAgentMode
        : null
    const copilotAgentModeLabel = displayCopilotAgentMode
        ? getCopilotAgentModeLabel(displayCopilotAgentMode)
        : null
    const reasoningEffort = getReasoningEffortForFlavor(
        props.agentFlavor,
        props.modelReasoningEffort,
        props.effort
    )
    const displaysReasoning = shouldShowReasoningStatusLabel(props.agentFlavor, reasoningEffort)
    const reasoningLabel = displaysReasoning
        ? formatReasoningLabel(reasoningEffort, headerMetadata.showLabels)
        : null
    const compactReasoningLabel = displaysReasoning
        ? formatCompactReasoningLabel(reasoningEffort)
        : null
    const codexFastMode = shouldShowCodexFastBadge(props.agentFlavor, props.serviceTier)

    return (
        <div className="flex min-w-0 items-baseline justify-between gap-2 px-2 pb-1">
            <div className="flex min-w-0 items-baseline gap-2">
                {connectionStatus.hasPendingRequests && hasActionableShortcut ? (
                    actionableRequests.length === 1 ? (
                        <button
                            type="button"
                            className="relative top-px flex shrink-0 cursor-pointer items-center gap-1.5 rounded-sm bg-transparent p-0 text-left outline-none focus-visible:ring-1 focus-visible:ring-[var(--app-link)] sm:top-0.5"
                            aria-label={connectionStatus.text}
                            title={connectionStatus.text}
                            onClick={() => props.onPendingRequestClick?.(actionableRequests[0]!.id)}
                        >
                            <span
                                aria-hidden="true"
                                className={`h-2 w-2 rounded-full ${connectionStatus.dotColor} ${connectionStatus.isPulsing ? 'animate-pulse' : ''}`}
                            />
                            <span className={`whitespace-nowrap text-xs ${connectionStatus.color}`}>
                                {connectionStatus.text}
                            </span>
                        </button>
                    ) : (
                        <Popover.Root open={pendingMenuOpen} onOpenChange={setPendingMenuOpen}>
                            <Popover.Trigger asChild>
                                <button
                                    type="button"
                                    className="relative top-px flex shrink-0 cursor-pointer items-center gap-1.5 rounded-sm bg-transparent p-0 text-left outline-none focus-visible:ring-1 focus-visible:ring-[var(--app-link)] sm:top-0.5"
                                    aria-label={connectionStatus.text}
                                    title={connectionStatus.text}
                                >
                                    <span
                                        aria-hidden="true"
                                        className={`h-2 w-2 rounded-full ${connectionStatus.dotColor} ${connectionStatus.isPulsing ? 'animate-pulse' : ''}`}
                                    />
                                    <span className={`whitespace-nowrap text-xs ${connectionStatus.color}`}>
                                        {connectionStatus.text}
                                    </span>
                                </button>
                            </Popover.Trigger>
                            <Popover.Portal>
                                <Popover.Content
                                    side="top"
                                    align="start"
                                    alignOffset={-8}
                                    sideOffset={6}
                                    collisionPadding={12}
                                    className="z-50 w-[calc(100vw-1.5rem)] rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] p-1 shadow-lg sm:w-fit sm:min-w-[14rem] sm:max-w-[28rem]"
                                >
                                    <div className="flex flex-col">
                                        {actionableRequests.map((request) => {
                                            const detail = getPendingRequestDetail(request)
                                            const label = request.kind === 'input'
                                                ? t('misc.inputRequired')
                                                : t('misc.permissionRequired')
                                            const moreLabel = detail.moreCount > 0
                                                ? t('misc.moreQuestions', { count: detail.moreCount })
                                                : null
                                            const accessibleDetail = moreLabel
                                                ? `${detail.text} ${moreLabel}`
                                                : detail.text
                                            return (
                                                <button
                                                    key={request.id}
                                                    type="button"
                                                    aria-label={`${label} ${accessibleDetail}`}
                                                    title={accessibleDetail}
                                                    className="flex min-h-12 w-full min-w-0 items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-[var(--app-subtle-bg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--app-link)]"
                                                    onClick={() => {
                                                        setPendingMenuOpen(false)
                                                        props.onPendingRequestClick?.(request.id)
                                                    }}
                                                >
                                                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                                                        <span className="font-medium text-[var(--app-fg)]">
                                                            {label}
                                                        </span>
                                                        <span className="flex min-w-0 items-baseline gap-1.5 text-[11px] text-[var(--app-hint)]">
                                                            <span className={`min-w-0 truncate ${request.kind === 'permission' ? 'font-mono' : ''}`}>
                                                                {detail.text}
                                                            </span>
                                                            {moreLabel ? (
                                                                <span className="shrink-0 whitespace-nowrap">{moreLabel}</span>
                                                            ) : null}
                                                        </span>
                                                    </span>
                                                    <span aria-hidden="true" className="shrink-0 text-base text-[var(--app-hint)]">›</span>
                                                </button>
                                            )
                                        })}
                                    </div>
                                </Popover.Content>
                            </Popover.Portal>
                        </Popover.Root>
                    )
                ) : (
                    <div className="relative top-px sm:top-0.5 flex min-w-0 items-center gap-1.5">
                        <span
                            className={`h-2 w-2 shrink-0 rounded-full ${connectionStatus.dotColor} ${connectionStatus.isPulsing ? 'animate-pulse' : ''}`}
                        />
                        <span className={`min-w-0 whitespace-nowrap text-xs ${connectionStatus.color}`}>
                            {connectionStatus.isWorking
                                ? <WorkingLabel label={props.workingLabel} startedAt={props.activeTurnStartedAt} />
                                : connectionStatus.text}
                        </span>
                    </div>
                )}
                {contextUsageLabel ? (
                    <Popover.Root>
                        <Popover.Trigger asChild>
                            <button
                                type="button"
                                aria-label={t('misc.contextDetails')}
                                className={`shrink-0 cursor-pointer whitespace-nowrap rounded-sm bg-transparent p-0 text-[10px] leading-4 outline-none focus-visible:ring-1 focus-visible:ring-[var(--app-link)] ${contextWarning?.color ?? 'text-[var(--app-hint)]'}`}
                            >
                                <span className="sm:hidden">{compactContextUsageLabel}</span>
                                <span className="hidden items-center gap-2 sm:inline-flex">
                                    {contextUsedPercentage !== null ? (
                                        <span
                                            aria-hidden="true"
                                            className="h-1 w-12 shrink-0 overflow-hidden rounded-full bg-[var(--app-link-muted)]"
                                        >
                                            <span
                                                className="block h-full rounded-full bg-current"
                                                style={{ width: `${contextUsedPercentage}%` }}
                                            />
                                        </span>
                                    ) : null}
                                    <span>{contextUsageLabel}</span>
                                </span>
                            </button>
                        </Popover.Trigger>
                        <Popover.Portal>
                            <Popover.Content
                                side="top"
                                align="start"
                                sideOffset={6}
                                collisionPadding={8}
                                className="z-50 rounded-md border border-[var(--app-border)] bg-[var(--app-bg)] px-3 py-2 shadow-lg"
                            >
                                <div className="flex max-w-[min(22rem,calc(100vw-1rem))] flex-col gap-1 text-xs leading-tight text-[var(--app-fg)]">
                                    {contextUsageDetails?.cacheRead ? (
                                        <span className="break-words">
                                            {t('misc.contextCache', { value: contextUsageDetails.cacheRead })}
                                        </span>
                                    ) : null}
                                    <span className="break-words">
                                        {contextUsageDetails?.usedPercentage === null
                                            ? t('misc.contextUsedTokens', { value: contextUsageDetails.used })
                                            : t('misc.contextUsed', {
                                                value: contextUsageDetails?.used ?? '',
                                                percent: contextUsageDetails?.usedPercentage ?? 0
                                            })}
                                    </span>
                                    {contextUsageDetails?.remaining && contextUsageDetails.remainingPercentage !== null ? (
                                        <span className="break-words">
                                            {t('misc.contextRemaining', {
                                                value: contextUsageDetails.remaining,
                                                percent: contextUsageDetails.remainingPercentage
                                            })}
                                        </span>
                                    ) : null}
                                </div>
                            </Popover.Content>
                        </Popover.Portal>
                    </Popover.Root>
                ) : null}
                {props.machineId ? (
                    <AgentQuotaStatus
                        machineId={props.machineId}
                        agentFlavor={props.agentFlavor}
                        model={quotaModel}
                    />
                ) : null}
            </div>

            <div className="flex min-w-0 shrink-0 items-baseline gap-2">
                {props.inputTranslation ? <InputTranslationChip {...props.inputTranslation} /> : null}
                {reasoningLabel ? (
                    <span className="whitespace-nowrap text-xs text-[var(--app-hint)]">
                        <span className="sm:hidden">{compactReasoningLabel}</span>
                        <span className="hidden sm:inline">{reasoningLabel}</span>
                    </span>
                ) : null}
                {codexFastMode ? (
                    <span className="whitespace-nowrap text-xs text-[#34C759]">
                        fast
                    </span>
                ) : null}
                {collaborationModeLabel ? (
                    <span className="whitespace-nowrap text-xs text-blue-500">
                        {collaborationModeLabel}
                    </span>
                ) : null}
                {copilotAgentModeLabel ? (
                    <span className="whitespace-nowrap text-xs text-blue-500">
                        {copilotAgentModeLabel}
                    </span>
                ) : null}
                {displayPermissionMode ? (
                    <span className={`whitespace-nowrap text-xs ${permissionModeColor}`}>
                        {permissionModeLabel}
                    </span>
                ) : null}
            </div>
        </div>
    )
}
