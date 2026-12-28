import type { ApiSessionClient } from '@/api/apiSession'
import type { AgentState } from '@/api/types'
import type { AgentBackend, PermissionRequest, PermissionResponse } from '@/agent/types'
import type { AgentStateRequest, PermissionMode } from '@hapi/protocol/types'
import { deriveToolInput, deriveToolName, sanitizePermissionToolInput } from '@/agent/utils'
import { logger } from '@/ui/logger'
import { settleRequestsOfPreviousAgentProcess } from '@/modules/common/permission/settleStaleRequests'
import {
    BasePermissionHandler,
    type AutoApprovalDecision,
    type AutoApprovalRuleSet,
    type PendingPermissionRequest,
    type PermissionCompletion
} from './BasePermissionHandler'

interface PermissionResponseMessage {
    id: string
    approved: boolean
    decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort'
    reason?: string
    answers?: Record<string, string[]>
}

export type UserAnswer = {
    decision: NonNullable<PermissionResponseMessage['decision']>
    answers?: Record<string, string[]>
}

function pickOptionId(request: PermissionRequest, preferredKinds: string[], fallbackToFirst = true): string | null {
    for (const kind of preferredKinds) {
        const match = request.options.find((option) => option.kind === kind)
        if (match) return match.optionId
    }
    return fallbackToFirst ? request.options[0]?.optionId ?? null : null
}

function approvalOptionsFor(request: PermissionRequest) {
    const options: NonNullable<AgentStateRequest['approvalOptions']> = []
    if (request.options.some(option => option.kind === 'allow_once')) options.push('approved')
    if (request.options.some(option => option.kind === 'allow_always')) options.push('approved_for_session')
    if (request.options.some(option => option.kind === 'reject_once' || option.kind === 'reject_always')) options.push('denied')
    return options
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
    const optionId = pickOptionId(request, ['reject_once', 'reject_always'], false)
    return optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' }
}

type CompletedRequests = NonNullable<AgentState['completedRequests']>

/**
 * Automatic approvals kept in agent state. They used to stay forever, each with
 * the tool's full input, and the whole agent state goes to the hub on every
 * change: one long always-proceed session reached 9,102 of them (14.8 MB), which
 * the hub validated, stored and broadcast again for every tool call. The tool
 * call's own message already carries its input. Requests the user answered are
 * all kept.
 */
export const AUTO_APPROVAL_HISTORY_LIMIT = 200

// An automatic approval completes the moment it is created; a request the user
// answered completes later.
function isAutoApproval(entry: CompletedRequests[string]): boolean {
    return entry.status === 'approved'
        && entry.answers === undefined
        && entry.createdAt != null
        && entry.createdAt === entry.completedAt
}

export function withAutoApproval(
    completed: AgentState['completedRequests'],
    id: string,
    entry: CompletedRequests[string]
): CompletedRequests {
    const next: CompletedRequests = { ...completed, [id]: entry }
    const automatic = Object.keys(next)
        .filter((key) => isAutoApproval(next[key]!))
        .sort((a, b) => (next[a]!.completedAt ?? 0) - (next[b]!.completedAt ?? 0))
    for (const key of automatic.slice(0, Math.max(0, automatic.length - AUTO_APPROVAL_HISTORY_LIMIT))) {
        delete next[key]
    }
    return next
}

/** Shared HAPI permission bridge for ACP agents with one-shot choices. */
export class AcpPermissionHandler extends BasePermissionHandler<PermissionResponseMessage, void> {
    private readonly pendingBackendRequests = new Map<string, PermissionRequest>()
    private readonly userWaitEnds = new Map<string, () => void>()
    private readonly userQuestions = new Map<string, (answer: UserAnswer) => void>()
    // Clients hide a pending request whose id was already completed.
    private readonly usedIds = new Set<string>()

    constructor(
        session: ApiSessionClient,
        private readonly backend: AgentBackend,
        private readonly getPermissionMode: () => PermissionMode | undefined,
        private readonly options: {
            // Agents that title requests with free text (agy: the command
            // line) turn off the HAPI tool-name hints, which could match it.
            autoApprovalRules?: AutoApprovalRuleSet
            // A long-lived agent process outlives mode switches, so automatic
            // approvals must not leave standing grants behind.
            autoApproveOnce?: boolean
            strictApprovalOptions?: boolean
            abortPrompt?: () => Promise<void>
            // Questions need the user's answer in every mode.
            requiresUser?: (request: PermissionRequest) => boolean
            // Called when a request starts waiting for the user; the returned
            // callback runs once it is answered (agents timing their own work).
            onUserWait?: () => () => void
            // Called synchronously when a permission 'abort' decision cancels
            // the prompt through the backend directly (never via the
            // launcher's abort handler). Flavors that track cancels — e.g.
            // dsh's implicit session-end detection on custom wrappers that
            // close the session on session/cancel — use this to arm their
            // detector for that cancel.
            onCancelIssued?: () => void
            // Optional per-request auto-approval override evaluated when `requiresUser` is false.
            resolveAutoApproval?: (
                request: PermissionRequest,
                mode: PermissionMode | undefined
            ) => AutoApprovalDecision | null
        } = {}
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
        const toolInput = sanitizePermissionToolInput(toolName, deriveToolInput(request))
        const mode = this.getPermissionMode()
        const autoDecision = this.options.requiresUser?.(request)
            ? null
            : (
                this.options.resolveAutoApproval?.(request, mode)
                ?? this.resolveAutoApprovalDecision(
                    mode,
                    toolName,
                    request.toolCallId,
                    this.options.autoApprovalRules
                )
            )
        if (autoDecision) {
            const decision = this.options.autoApproveOnce && autoDecision === 'approved_for_session'
                ? 'approved'
                : autoDecision
            void this.autoApprove(request, toolName, decision)
            return
        }

        this.pendingBackendRequests.set(request.id, request)
        this.usedIds.add(request.id)
        this.startUserWait(request.id)
        this.addPendingRequest(request.id, toolName, toolInput, {
            resolve: () => {},
            reject: () => {}
        }, request.toolCallId, this.options.strictApprovalOptions ? { approvalOptions: approvalOptionsFor(request) } : undefined)
        logger.debug(`[ACP] Permission request queued for ${toolName} (${request.id})`)
    }

    private async autoApprove(
        request: PermissionRequest,
        toolName: string,
        decision: AutoApprovalDecision
    ): Promise<void> {
        await this.backend.respondToPermission(request.sessionId, request, mapDecisionToOutcome(request, decision))
        const timestamp = Date.now()
        this.client.updateAgentState((currentState) => ({
            ...currentState,
            completedRequests: withAutoApproval(currentState.completedRequests, request.id, {
                tool: toolName,
                toolCallId: request.toolCallId,
                // The schema requires the key; the tool call's message has the input.
                arguments: null,
                createdAt: timestamp,
                completedAt: timestamp,
                status: 'approved',
                decision
            })
        }))
    }

    /**
     * A question the agent asks the user, shown as `toolName` with `input`.
     * Never answered automatically, whatever the permission mode.
     */
    askUser(id: string, toolName: string, input: unknown, toolCallId?: string): Promise<UserAnswer> {
        return new Promise((resolve) => {
            this.userQuestions.set(id, resolve)
            this.usedIds.add(id)
            this.startUserWait(id)
            this.addPendingRequest(id, toolName, input, { resolve: () => {}, reject: () => {} }, toolCallId)
        })
    }

    protected onResponseReceived(response: PermissionResponseMessage): void {
        if (!this.options.strictApprovalOptions) return
        const request = this.pendingBackendRequests.get(response.id)
        if (!request) return
        const decision = response.decision ?? (response.approved ? 'approved' : 'denied')
        if (decision !== 'abort' && !approvalOptionsFor(request).includes(decision)) {
            throw new Error('The agent did not offer this permission option')
        }
    }

    protected async handlePermissionResponse(
        response: PermissionResponseMessage,
        pending: PendingPermissionRequest<void>
    ): Promise<PermissionCompletion> {
        const question = this.userQuestions.get(response.id)
        if (question) {
            this.userQuestions.delete(response.id)
            const decision = response.decision ?? (response.approved ? 'approved' : 'denied')
            this.endUserWait(response.id)
            question(response.answers ? { decision, answers: response.answers } : { decision })
            pending.resolve()
            return {
                status: response.approved ? 'approved' : 'denied',
                decision,
                reason: response.reason,
                answers: response.answers
            }
        }
        const request = this.pendingBackendRequests.get(response.id)
        this.pendingBackendRequests.delete(response.id)
        const decision = response.decision ?? (response.approved ? 'approved' : 'denied')

        const abortPrompt = decision === 'abort' ? this.options.abortPrompt : undefined
        if (decision === 'abort' && request && !abortPrompt) {
            this.options.onCancelIssued?.()
            await this.backend.cancelPrompt(request.sessionId)
        }
        if (request) {
            const answer = this.backend.respondToPermission(request.sessionId, request, mapDecisionToOutcome(request, decision))
            if (abortPrompt) await Promise.all([answer, abortPrompt()])
            else await answer
        }
        this.endUserWait(response.id)
        pending.resolve()

        return {
            status: response.approved ? 'approved' : 'denied',
            decision,
            reason: response.reason
        }
    }

    protected handleMissingPendingResponse(response: PermissionResponseMessage): void {
        logger.debug('[ACP] Permission response received for unknown request', response.id)
    }

    private startUserWait(id: string): void {
        const end = this.options.onUserWait?.()
        if (end) this.userWaitEnds.set(id, end)
    }

    private endUserWait(id: string): void {
        const end = this.userWaitEnds.get(id)
        this.userWaitEnds.delete(id)
        end?.()
    }

    /** Whether a request with this id is open or was already shown. */
    isUsed(id: string): boolean {
        return this.usedIds.has(id) || this.pendingRequests.has(id)
    }

    hasPendingRequests(): boolean {
        return this.pendingBackendRequests.size > 0 || this.userQuestions.size > 0
    }

    async cancelAll(reason: string): Promise<void> {
        // Questions first: answering them cannot fail, while a permission
        // reply can throw once the agent process is gone.
        const questions = Array.from(this.userQuestions.entries())
        this.userQuestions.clear()
        for (const [id, answer] of questions) {
            this.endUserWait(id)
            answer({ decision: 'abort' })
        }
        const pending = Array.from(this.pendingBackendRequests.values())
        this.pendingBackendRequests.clear()
        for (const request of pending) {
            await this.backend.respondToPermission(request.sessionId, request, { outcome: 'cancelled' })
            this.endUserWait(request.id)
        }
        this.cancelPendingRequests({
            completedReason: reason,
            rejectMessage: reason,
            decision: 'abort'
        })
    }
}
