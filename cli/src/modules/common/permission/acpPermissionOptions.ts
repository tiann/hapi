import type { PermissionRequest, PermissionResponse } from '@/agent/types'
import type { AutoApprovalDecision } from './BasePermissionHandler'

export type AcpPermissionReply = {
    approved: boolean
    decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort'
}

function findOption(request: PermissionRequest, kind: string) {
    return request.options.find((option) => option.kind === kind)
}

export function getAcpAllowOptions(request: PermissionRequest): Record<string, string> {
    const once = findOption(request, 'allow_once')
    const always = findOption(request, 'allow_always')
    return {
        ...(once && { allow_once: once.name }),
        ...(always && { allow_always: always.name })
    }
}

export function selectAcpAutoApproval(request: PermissionRequest, maximum: AutoApprovalDecision) {
    const option = maximum === 'approved_for_session'
        ? findOption(request, 'allow_always') ?? findOption(request, 'allow_once')
        : findOption(request, 'allow_once')
    if (!option) return null
    const decision: AutoApprovalDecision = option.kind === 'allow_always' ? 'approved_for_session' : 'approved'
    return { decision, optionId: option.optionId }
}

export function denyAcpPlanPermission(request: PermissionRequest): PermissionResponse {
    const option = findOption(request, 'reject_once') ?? findOption(request, 'reject_always')
    return option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' }
}

export function resolveAcpPermissionReply(request: PermissionRequest, reply: AcpPermissionReply): {
    decision: NonNullable<AcpPermissionReply['decision']>
    outcome: PermissionResponse
} {
    const decision = reply.decision ?? (reply.approved ? 'approved' : 'denied')
    const grantsPermission = decision === 'approved' || decision === 'approved_for_session'
    if (reply.approved !== grantsPermission) {
        throw new Error('Permission response conflicts with its requested decision')
    }
    const kind = decision === 'approved' ? 'allow_once'
        : decision === 'approved_for_session' ? 'allow_always' : 'reject_once'
    const option = decision === 'abort' ? undefined : findOption(request, kind)
    if (grantsPermission && !option) throw new Error(`Agent does not offer ${kind} for this request`)
    return { decision, outcome: option ? { outcome: 'selected', optionId: option.optionId } : { outcome: 'cancelled' } }
}
