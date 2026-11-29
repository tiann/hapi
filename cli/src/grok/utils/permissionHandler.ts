import type { ApiSessionClient } from '@/api/apiSession'
import type { AgentBackend, PermissionRequest } from '@/agent/types'
import type { PermissionModeOf, Flavors } from '@hapi/protocol/types'
import { deriveToolInput, deriveToolName } from '@/agent/utils'
import { logger } from '@/ui/logger'
import { settleRequestsOfPreviousAgentProcess } from '@/modules/common/permission/settleStaleRequests'
import { denyAcpPlanPermission, getAcpAllowOptions, resolveAcpPermissionReply, selectAcpAutoApproval, type AcpPermissionReply } from '@/modules/common/permission/acpPermissionOptions'
import {
    BasePermissionHandler,
    type AutoApprovalDecision,
    type PendingPermissionRequest,
    type PermissionCompletion
} from '@/modules/common/permission/BasePermissionHandler'

interface PermissionResponseMessage extends AcpPermissionReply {
    id: string
    reason?: string
}

export class GrokPermissionHandler extends BasePermissionHandler<PermissionResponseMessage, void> {
    private readonly pendingBackendRequests = new Map<string, PermissionRequest>()

    constructor(
        session: ApiSessionClient,
        private readonly backend: AgentBackend,
        private readonly getPermissionMode: () => PermissionModeOf<typeof Flavors.grok> | undefined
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

        const autoDecision: AutoApprovalDecision | null = mode === 'bypassPermissions'
            ? 'approved_for_session'
            : this.resolveAutoApprovalDecision(mode, toolName, request.toolCallId)
        const grant = autoDecision && selectAcpAutoApproval(request, autoDecision)
        if (grant) {
            void this.autoApprove(request, toolName, toolInput, grant.decision, grant.optionId)
            return
        }
        if (mode === 'plan') {
            void this.denyForPlanMode(request, toolName, toolInput)
            return
        }

        this.pendingBackendRequests.set(request.id, request)
        this.addPendingRequest(request.id, toolName, toolInput, {
            resolve: () => {},
            reject: () => {}
        }, request.toolCallId, getAcpAllowOptions(request))
        logger.debug(`[Grok] Permission request queued for ${toolName} (${request.id})`)
    }

    private async autoApprove(
        request: PermissionRequest,
        toolName: string,
        toolInput: unknown,
        decision: AutoApprovalDecision,
        optionId: string
    ): Promise<void> {
        await this.backend.respondToPermission(request.sessionId, request, { outcome: 'selected', optionId })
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
        const outcome = denyAcpPlanPermission(request)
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

    protected onResponseReceived(response: PermissionResponseMessage): void {
        const request = this.pendingBackendRequests.get(response.id)
        if (request) resolveAcpPermissionReply(request, response)
    }

    protected async handlePermissionResponse(
        response: PermissionResponseMessage,
        pending: PendingPermissionRequest<void>
    ): Promise<PermissionCompletion> {
        const request = this.pendingBackendRequests.get(response.id)
        this.pendingBackendRequests.delete(response.id)
        const decision = response.decision ?? (response.approved ? 'approved' : 'denied')

        if (decision === 'abort' && request) {
            await this.backend.cancelPrompt(request.sessionId)
        }
        if (request) {
            const { outcome } = resolveAcpPermissionReply(request, response)
            await this.backend.respondToPermission(request.sessionId, request, outcome)
        }
        pending.resolve()

        return {
            status: response.approved ? 'approved' : 'denied',
            decision,
            reason: response.reason
        }
    }

    protected handleMissingPendingResponse(response: PermissionResponseMessage): void {
        logger.debug('[Grok] Permission response received for unknown request', response.id)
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
