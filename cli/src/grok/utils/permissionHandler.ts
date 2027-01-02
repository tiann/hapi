import type { ApiSessionClient } from '@/api/apiSession'
import type { AgentBackend, PermissionRequest, PermissionResponse } from '@/agent/types'
import type { PermissionModeOf, Flavors } from '@hapi/protocol/types'
import { deriveToolInput, deriveToolName } from '@/agent/utils'
import { logger } from '@/ui/logger'
import { settleRequestsOfPreviousAgentProcess } from '@/modules/common/permission/settleStaleRequests'
import { acpPermissionOptions, chosenAcpOption, isAcpChoiceRequest } from '@/modules/common/permission/acpPermissionOptions'
import type { AcpSessionGrants } from '@/modules/common/permission/acpSessionGrants'
import {
    BasePermissionHandler,
    type AutoApprovalDecision,
    type PendingPermissionRequest,
    type PermissionCompletion
} from '@/modules/common/permission/BasePermissionHandler'

interface PermissionResponseMessage {
    id: string
    approved: boolean
    decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort'
    reason?: string
    optionId?: string
}

function pickOptionId(
    request: PermissionRequest,
    preferredKinds: string[],
    options: { fallbackToFirst?: boolean } = {}
): string | null {
    for (const kind of preferredKinds) {
        const match = request.options.find((option) => option.kind === kind)
        if (match) return match.optionId
    }
    if (options.fallbackToFirst === false) return null
    return request.options[0]?.optionId ?? null
}

function mapDecisionToOutcome(
    request: PermissionRequest,
    decision: PermissionResponseMessage['decision']
): PermissionResponse {
    if (decision === 'abort') return { outcome: 'cancelled' }
    if (decision === 'approved_for_session') {
        const optionId = pickOptionId(request, ['allow_always', 'allow_once'])
        return optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' }
    }
    if (decision === 'approved') {
        const optionId = pickOptionId(request, ['allow_once', 'allow_always'])
        return optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' }
    }
    return denialOutcome(request)
}

function denialOutcome(request: PermissionRequest): PermissionResponse {
    const optionId = pickOptionId(request, ['reject_once', 'reject_always'], { fallbackToFirst: false })
    return optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' }
}

export class GrokPermissionHandler extends BasePermissionHandler<PermissionResponseMessage, void> {
    private readonly pendingBackendRequests = new Map<string, PermissionRequest>()

    constructor(
        session: ApiSessionClient,
        private readonly backend: AgentBackend,
        private readonly getPermissionMode: () => PermissionModeOf<typeof Flavors.grok> | undefined,
        private readonly sessionGrants?: AcpSessionGrants
    ) {
        super(session)
        settleRequestsOfPreviousAgentProcess(this.backend, session)
        this.backend.onPermissionRequest((request) => this.handlePermissionRequest(request))
    }

    private handlePermissionRequest(request: PermissionRequest): void {
        const toolName = deriveToolName({
            title: request.title,
            kind: request.kind,
            rawInput: request.rawInput
        })
        const toolInput = deriveToolInput(request)
        const mode = this.getPermissionMode() ?? 'default'

        const autoDecision: AutoApprovalDecision | null = isAcpChoiceRequest(request)
            ? null
            : mode === 'bypassPermissions'
            ? 'approved_for_session'
            : this.resolveAutoApprovalDecision(mode, toolName, request.toolCallId)
        if (autoDecision) {
            void this.autoApprove(request, toolName, toolInput, autoDecision)
            return
        }
        if (mode === 'plan') {
            void this.denyForPlanMode(request, toolName, toolInput)
            return
        }
        if (this.sessionGrants?.covers(request)) {
            void this.autoApprove(request, toolName, toolInput, 'approved')
            return
        }

        this.pendingBackendRequests.set(request.id, request)
        this.addPendingRequest(request.id, toolName, toolInput, {
            resolve: () => {},
            reject: () => {}
        }, request.toolCallId, {
            choices: acpPermissionOptions(request, { lastingScope: 'permanent', abort: true }, this.sessionGrants)
        })
        logger.debug(`[Grok] Permission request queued for ${toolName} (${request.id})`)
    }

    private async autoApprove(
        request: PermissionRequest,
        toolName: string,
        toolInput: unknown,
        decision: AutoApprovalDecision
    ): Promise<void> {
        await this.backend.respondToPermission(request.sessionId, request, mapDecisionToOutcome(request, decision))
        this.client.updateAgentState((currentState) => ({
            ...currentState,
            completedRequests: {
                ...currentState.completedRequests,
                [request.id]: {
                    tool: toolName,
                    toolCallId: request.toolCallId,
                    arguments: toolInput,
                    createdAt: Date.now(),
                    completedAt: Date.now(),
                    status: 'approved',
                    decision
                }
            }
        }))
    }

    private async denyForPlanMode(
        request: PermissionRequest,
        toolName: string,
        toolInput: unknown
    ): Promise<void> {
        const outcome = denialOutcome(request)
        await this.backend.respondToPermission(request.sessionId, request, outcome)
        const status = outcome.outcome === 'selected' ? 'denied' : 'canceled'
        const timestamp = Date.now()
        this.client.updateAgentState((currentState) => ({
            ...currentState,
            completedRequests: {
                ...currentState.completedRequests,
                [request.id]: {
                    tool: toolName,
                    toolCallId: request.toolCallId,
                    arguments: toolInput,
                    createdAt: timestamp,
                    completedAt: timestamp,
                    status,
                    reason: 'Plan mode blocks tool execution',
                    decision: status === 'denied' ? 'denied' : 'abort'
                }
            }
        }))
    }

    protected async handlePermissionResponse(
        response: PermissionResponseMessage,
        pending: PendingPermissionRequest<void>
    ): Promise<PermissionCompletion> {
        const request = this.pendingBackendRequests.get(response.id)
        this.pendingBackendRequests.delete(response.id)
        const chosen = request ? chosenAcpOption(request, response.optionId, this.getPermissionMode() === 'plan' ? undefined : this.sessionGrants) : null
        const decision = chosen?.decision ?? response.decision ?? (response.approved ? 'approved' : 'denied')

        if (decision === 'abort' && request) {
            await this.backend.cancelPrompt(request.sessionId)
        }
        if (request) {
            await this.backend.respondToPermission(
                request.sessionId,
                request,
                chosen?.outcome ?? mapDecisionToOutcome(request, decision)
            )
        }
        pending.resolve()

        return {
            status: decision.startsWith('approved') ? 'approved' : 'denied',
            decision,
            reason: chosen?.reason ?? response.reason
        }
    }

    protected handleMissingPendingResponse(response: PermissionResponseMessage): void {
        logger.debug('[Grok] Permission response received for unknown request', response.id)
    }

    hasPendingRequests(): boolean {
        return this.pendingRequests.size > 0
    }

    async cancelAll(reason: string): Promise<void> {
        const pending = Array.from(this.pendingBackendRequests.values())
        this.pendingBackendRequests.clear()
        for (const request of pending) {
            await this.backend.respondToPermission(request.sessionId, request, { outcome: 'cancelled' })
        }
        this.cancelPendingRequests({
            completedReason: reason,
            rejectMessage: reason,
            decision: 'abort'
        })
    }
}
