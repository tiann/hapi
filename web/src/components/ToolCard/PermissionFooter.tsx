import { useMemo, useState } from 'react'
import type { ApiClient } from '@/api/client'
import type { SessionMetadataSummary } from '@/types/api'
import type { ChatToolCall, ToolPermission } from '@/chat/types'
import { usePlatform } from '@/hooks/usePlatform'
import { Spinner } from '@/components/Spinner'
import { getPermissionReplyStyle } from '@hapi/protocol'
import type { PermissionOption, PermissionOptionAction } from '@hapi/protocol/schemas'
import { getInputStringAny } from '@/lib/toolInputUtils'
import { useTranslation } from '@/lib/use-translation'
import { isAsyncRequestUserInput } from '@/components/ToolCard/requestUserInput'

function isToolAllowedForSession(toolName: string, toolInput: unknown, allowedTools: string[] | undefined): boolean {
    if (!allowedTools || allowedTools.length === 0) return false
    if (allowedTools.includes(toolName)) return true

    if (toolName === 'Bash') {
        const command = getInputStringAny(toolInput, ['command', 'cmd'])
        if (command) {
            return allowedTools.includes(`Bash(${command})`)
        }
    }

    return false
}

function formatPermissionSummary(permission: ToolPermission, toolName: string, toolInput: unknown, decision: boolean, t: (key: string) => string): string {
    if (permission.answerSubmitted) return t('tool.answerSentWaiting')
    if (toolName === 'CursorAskQuestion' && permission.status === 'denied' && permission.reason === 'Skipped') return t('tool.questionSkipped')
    if (permission.status === 'resolved') return t('tool.resolved')
    if (permission.status === 'pending') return t('tool.waitingForApproval')
    if (permission.status === 'canceled') return permission.reason ? `${t('tool.canceled')}: ${permission.reason}` : t('tool.canceled')

    if (decision) {
        if (permission.status === 'approved' && permission.decision === 'approved_for_session') return t('tool.approvedForSession')
        if (permission.status === 'approved') return t('tool.approved')
        if (permission.status === 'denied' && permission.decision === 'abort') return permission.reason ? `${t('tool.aborted')}: ${permission.reason}` : t('tool.aborted')
        if (permission.status === 'denied') return permission.reason ? `${t('tool.deny')}: ${permission.reason}` : t('tool.deny')
        return t('tool.allow')
    }

    if (permission.status === 'approved') {
        if (permission.mode === 'acceptEdits') return t('tool.approvedAllowAllEdits')
        if (permission.decision === 'approved_for_session' || isToolAllowedForSession(toolName, toolInput, permission.allowedTools)) return t('tool.approvedForSession')
        return t('tool.approved')
    }

    if (permission.status === 'denied') {
        return permission.reason ? `${t('tool.deny')}: ${permission.reason}` : t('tool.deny')
    }

    return t('tool.allow')
}

/**
 * What the permission footer renders; null means nothing. ToolCard uses this
 * too, so the card body and the footer cannot disagree about visibility.
 */
export function permissionFooterContent(permission: ToolPermission | undefined, toolName: string, toolInput: unknown): 'controls' | 'status' | 'reason' | null {
    if (!permission) return null
    if (permission.status === 'pending') return 'controls'
    if (permission.status === 'resolved') return 'status'
    // A canceled optional question loses its form, so its history needs a visible
    // outcome even without a reason. "Canceled" also covers runtime withdrawal.
    if (permission.status === 'canceled' && isAsyncRequestUserInput(toolName, toolInput)) return 'status'
    // Keep the thread minimal: approval is already reflected by tool state/icon.
    if ((permission.status === 'denied' || permission.status === 'canceled') && permission.reason) return 'reason'
    return null
}

const OPTION_LABEL_KEYS: Record<PermissionOptionAction, string> = {
    allow: 'tool.allow',
    allow_rules: 'tool.option.allowRules',
    allow_same_request: 'tool.option.allowSameRequest',
    allow_edits: 'tool.option.allowEdits',
    deny: 'tool.deny',
    abort: 'tool.abortLabel'
}

function optionLabel(option: PermissionOption, t: (key: string, params?: Record<string, string>) => string): string {
    if (!option.action || !Object.hasOwn(OPTION_LABEL_KEYS, option.action)) return option.label
    const key = option.action === 'allow_rules' && option.scope === 'session'
        ? 'tool.option.allowRulesSession'
        : OPTION_LABEL_KEYS[option.action as PermissionOptionAction]
    return t(key, { rules: option.rules?.join(', ') ?? '' })
}

function optionTone(option: PermissionOption): 'allow' | 'deny' | 'neutral' {
    if (option.kind !== 'allow') return 'deny'
    return option.scope === 'session' || option.scope === 'permanent' ? 'neutral' : 'allow'
}

function PermissionRowButton(props: {
    label: string
    hint?: string
    tone: 'allow' | 'deny' | 'neutral' | 'muted'
    loading?: boolean
    disabled: boolean
    onClick: () => void
}) {
    return (
        <button
            type="button"
            className={`flex w-full items-center justify-between gap-3 rounded-[20px] bg-[var(--app-tool-card-bg)] px-3 py-2 text-left transition-colors hover:bg-[var(--app-tool-card-hover-bg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--app-link)] disabled:pointer-events-none disabled:opacity-50 ${
                props.tone === 'allow'
                    ? 'text-[var(--app-badge-success-text)]'
                    : props.tone === 'deny'
                        ? 'text-[var(--app-badge-error-text)]'
                        : props.tone === 'muted'
                            ? 'text-[var(--app-tool-card-muted-action-fg)]'
                            : 'text-[var(--app-fg)]'
            }`}
            disabled={props.disabled}
            aria-busy={props.loading === true}
            onClick={props.onClick}
        >
            <span className="tracking-tight min-w-0 flex-1 text-sm font-medium leading-tight break-words">
                {props.label}
                {props.hint ? (
                    <span className="mt-0.5 block text-xs font-normal text-[var(--app-hint)]">{props.hint}</span>
                ) : null}
            </span>
            {props.loading ? (
                <span className="shrink-0">
                    <Spinner size="sm" label={null} className="text-current" />
                </span>
            ) : null}
        </button>
    )
}

export function PermissionFooter(props: {
    api: ApiClient
    sessionId: string
    metadata: SessionMetadataSummary | null
    tool: ChatToolCall
    disabled: boolean
    onDone: () => void
}) {
    const { t } = useTranslation()
    const { haptic } = usePlatform()
    const permission = props.tool.permission
    const [loading, setLoading] = useState<'allow' | 'deny' | 'abort' | null>(null)
    const [loadingAllEdits, setLoadingAllEdits] = useState(false)
    const [loadingForSession, setLoadingForSession] = useState(false)
    const [loadingOption, setLoadingOption] = useState<string | null>(null)
    const [error, setError] = useState<string | null>(null)

    const replyStyle = useMemo(
        () => getPermissionReplyStyle(props.metadata?.flavor, props.tool.name),
        [props.metadata, props.tool.name]
    )
    const decision = replyStyle === 'decision'
    const allowTools = replyStyle === 'allowTools'

    if (!permission) return null

    const summary = formatPermissionSummary(permission, props.tool.name, props.tool.input, decision, t)
    const isPending = permission.status === 'pending'

    const run = async (action: () => Promise<unknown>, hapticType: 'success' | 'error') => {
        if (props.disabled) return
        setError(null)
        try {
            await action()
            haptic.notification(hapticType)
            props.onDone()
        } catch (e) {
            haptic.notification('error')
            setError(e instanceof Error ? e.message : t('tool.requestFailed'))
        }
    }

    const toolName = props.tool.name
    const isEditTool = toolName === 'Edit'
        || toolName === 'MultiEdit'
        || toolName === 'Write'
        || toolName === 'NotebookEdit'
    const hideAllowForSession = toolName === 'Edit'
        || toolName === 'MultiEdit'
        || toolName === 'Write'
        || toolName === 'NotebookEdit'
        || toolName === 'exit_plan_mode'
        || toolName === 'ExitPlanMode'
        || toolName === 'CursorCreatePlan'

    const canAllowForSession = !decision && isPending && !hideAllowForSession
    const canAllowAllEdits = allowTools && isPending && isEditTool

    const approve = async () => {
        if (!isPending || loading || loadingAllEdits || loadingForSession) return
        setLoading('allow')
        await run(() => props.api.approvePermission(props.sessionId, permission.id), 'success')
        setLoading(null)
    }

    const approveAllEdits = async () => {
        if (!isPending || loading || loadingAllEdits || loadingForSession) return
        setLoadingAllEdits(true)
        await run(() => props.api.approvePermission(props.sessionId, permission.id, 'acceptEdits'), 'success')
        setLoadingAllEdits(false)
    }

    const approveForSession = async () => {
        if (!canAllowForSession || loading || loadingAllEdits || loadingForSession) return
        setLoadingForSession(true)
        if (allowTools) {
            const command = toolName === 'Bash' ? getInputStringAny(props.tool.input, ['command', 'cmd']) : null
            const toolIdentifier = toolName === 'Bash' && command ? `Bash(${command})` : toolName
            await run(() => props.api.approvePermission(props.sessionId, permission.id, { allowTools: [toolIdentifier] }), 'success')
        } else {
            await run(() => props.api.approvePermission(props.sessionId, permission.id, { decision: 'approved_for_session' }), 'success')
        }
        setLoadingForSession(false)
    }

    const deny = async () => {
        if (!isPending || loading || loadingAllEdits || loadingForSession) return
        setLoading('deny')
        await run(() => props.api.denyPermission(props.sessionId, permission.id), 'success')
        setLoading(null)
    }

    const approveDecision = async (value: 'approved' | 'approved_for_session') => {
        if (!isPending || loading || loadingForSession) return
        if (value === 'approved_for_session') {
            setLoadingForSession(true)
            await run(() => props.api.approvePermission(props.sessionId, permission.id, { decision: value }), 'success')
            setLoadingForSession(false)
            return
        }
        setLoading('allow')
        await run(() => props.api.approvePermission(props.sessionId, permission.id, { decision: value }), 'success')
        setLoading(null)
    }

    const abortDecision = async () => {
        if (!isPending || loading || loadingForSession) return
        setLoading('abort')
        await run(() => props.api.denyPermission(props.sessionId, permission.id, { decision: 'abort' }), 'success')
        setLoading(null)
    }

    const chooseOption = async (option: PermissionOption) => {
        if (!isPending || loadingOption !== null) return
        setLoadingOption(option.id)
        const reply = { optionId: option.id }
        await run(() => option.kind === 'allow'
            ? props.api.approvePermission(props.sessionId, permission.id, reply)
            : props.api.denyPermission(props.sessionId, permission.id, reply), 'success')
        setLoadingOption(null)
    }

    const content = permissionFooterContent(permission, toolName, props.tool.input)
    if (content === null) return null
    if (content === 'status') return <div className="mt-2 text-xs text-[var(--app-hint)]">{summary}</div>
    if (content === 'reason') {
        return (
            <div className="mt-2 rounded-xl border border-[var(--app-badge-error-border)] bg-[var(--app-badge-error-bg)] px-3 py-2 text-xs text-[var(--app-badge-error-text)]">
                {permission.reason}
            </div>
        )
    }

    return (
        <div className="rounded-2xl border border-[var(--app-border)] bg-[var(--app-bg)] p-3">
            <div className="text-xs font-medium text-[var(--app-hint)]">{summary}</div>

            {error ? (
                <div className="mt-2 rounded-xl border border-[var(--app-badge-error-border)] bg-[var(--app-badge-error-bg)] px-3 py-2 text-xs text-[var(--app-badge-error-text)]">
                    {error}
                </div>
            ) : null}

            <div className="mt-3 flex flex-col gap-1.5">
                {permission.options ? permission.options.map((option) => (
                    <PermissionRowButton
                        key={option.id}
                        label={optionLabel(option, t)}
                        hint={option.scope === 'permanent' ? t('tool.option.permanentHint') : undefined}
                        tone={optionTone(option)}
                        loading={loadingOption === option.id}
                        disabled={props.disabled || loadingOption !== null}
                        onClick={() => chooseOption(option)}
                    />
                )) : decision ? (
                    <>
                        <PermissionRowButton
                            label={t('tool.yes')}
                            tone="allow"
                            loading={loading === 'allow'}
                            disabled={props.disabled || loading !== null || loadingForSession}
                            onClick={() => approveDecision('approved')}
                        />
                        <PermissionRowButton
                            label={t('tool.yesForSession')}
                            tone="muted"
                            loading={loadingForSession}
                            disabled={props.disabled || loading !== null || loadingForSession}
                            onClick={() => approveDecision('approved_for_session')}
                        />
                        <PermissionRowButton
                            label={t('tool.abortLabel')}
                            tone="deny"
                            loading={loading === 'abort'}
                            disabled={props.disabled || loading !== null || loadingForSession}
                            onClick={abortDecision}
                        />
                    </>
                ) : (
                    <>
                        <PermissionRowButton
                            label={t('tool.allow')}
                            tone="allow"
                            loading={loading === 'allow'}
                            disabled={props.disabled || loading !== null || loadingAllEdits || loadingForSession}
                            onClick={approve}
                        />
                        {canAllowForSession ? (
                            <PermissionRowButton
                                label={t('tool.allowForSession')}
                                tone="muted"
                                loading={loadingForSession}
                                disabled={props.disabled || loading !== null || loadingAllEdits || loadingForSession}
                                onClick={approveForSession}
                            />
                        ) : null}
                        {canAllowAllEdits ? (
                            <PermissionRowButton
                                label={t('tool.allowAll')}
                                tone="muted"
                                loading={loadingAllEdits}
                                disabled={props.disabled || loading !== null || loadingAllEdits || loadingForSession}
                                onClick={approveAllEdits}
                            />
                        ) : null}
                        <PermissionRowButton
                            label={t('tool.deny')}
                            tone="deny"
                            loading={loading === 'deny'}
                            disabled={props.disabled || loading !== null || loadingAllEdits || loadingForSession}
                            onClick={deny}
                        />
                    </>
                )}
            </div>
        </div>
    )
}
