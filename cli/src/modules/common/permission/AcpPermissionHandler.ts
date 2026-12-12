import type { ApiSessionClient } from '@/api/apiSession'
import type { AgentBackend, PermissionRequest, PermissionResponse } from '@/agent/types'
import type { PermissionMode } from '@hapi/protocol/types'
import { PERMISSION_REQUEST_NOT_FOUND_MESSAGE } from '@hapi/protocol/rpcMethods'
import { deriveToolInput, deriveToolName } from '@/agent/utils'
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
    answers?: PermissionCompletion['answers']
}

export type UserAnswer = {
    decision: NonNullable<PermissionResponseMessage['decision']>
    answers?: PermissionResponseMessage['answers']
}

function pickOptionId(request: PermissionRequest, preferredKinds: string[]): string | null {
    for (const kind of preferredKinds) {
        const match = request.options.find((option) => option.kind === kind)
        if (match) return match.optionId
    }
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
    const optionId = pickOptionId(request, ['reject_once', 'reject_always'])
    return optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' }
}

/** Shared HAPI permission bridge for ACP agents with one-shot choices. */
export class AcpPermissionHandler extends BasePermissionHandler<PermissionResponseMessage, void> {
    private readonly pendingBackendRequests = new Map<string, PermissionRequest>()
    private readonly userWaitEnds = new Map<string, () => void>()
    private readonly userQuestions = new Map<string, (answer: UserAnswer) => void>()
    // Question ids registered through askUserUntilCancelled: teardown
    // cancelAll keeps these answerable because the owning agent cancels
    // them through the supplied signal (turn abort, transport death) and
    // that directed cancel retires the card.
    private readonly nativeAskIds = new Set<string>()
    // Clients hide a pending request whose id was already completed. Keep
    // the request's kind here even after its live resolver has been removed.
    private readonly usedIds = new Map<string, 'ordinary' | 'native'>()

    constructor(
        private readonly session: ApiSessionClient,
        private readonly backend: AgentBackend,
        private readonly getPermissionMode: () => PermissionMode | undefined,
        private readonly options: {
            // Agents that title requests with free text (agy: the command
            // line) turn off the HAPI tool-name hints, which could match it.
            autoApprovalRules?: AutoApprovalRuleSet
            // A long-lived agent process outlives mode switches, so automatic
            // approvals must not leave standing grants behind.
            autoApproveOnce?: boolean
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
            // Optional history projection for questions using the native
            // cancellable wait. The resolver still receives the wire payload.
            formatNativeQuestionHistory?: (input: unknown, answer: UserAnswer) => PermissionCompletion['answers']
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
        const toolInput = deriveToolInput(request)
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
            void this.autoApprove(request, toolName, toolInput, decision)
            return
        }

        this.pendingBackendRequests.set(request.id, request)
        this.usedIds.set(request.id, 'ordinary')
        this.startUserWait(request.id)
        this.addPendingRequest(request.id, toolName, toolInput, {
            resolve: () => {},
            reject: () => {}
        }, request.toolCallId)
        logger.debug(`[ACP] Permission request queued for ${toolName} (${request.id})`)
    }

    private async autoApprove(
        request: PermissionRequest,
        toolName: string,
        toolInput: unknown,
        decision: AutoApprovalDecision
    ): Promise<void> {
        await this.backend.respondToPermission(request.sessionId, request, mapDecisionToOutcome(request, decision))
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
                    status: 'approved',
                    decision
                }
            }
        }))
    }

    /**
     * A question the agent asks the user, shown as `toolName` with `input`.
     * Never answered automatically, whatever the permission mode.
     */
    askUser(id: string, toolName: string, input: unknown, toolCallId?: string): Promise<UserAnswer> {
        return new Promise((resolve) => {
            this.userQuestions.set(id, resolve)
            this.usedIds.set(id, this.nativeAskIds.has(id) ? 'native' : 'ordinary')
            this.startUserWait(id)
            this.addPendingRequest(id, toolName, input, { resolve: () => {}, reject: () => {} }, toolCallId)
        })
    }

    /** Wait without a deadline, withdrawing only this card when its transport aborts. */
    async askUserUntilCancelled(
        id: string, toolName: string, input: unknown, signal: AbortSignal, toolCallId?: string
    ): Promise<UserAnswer> {
        if (signal.aborted) return { decision: 'abort' }
        const cancel = () => {
            const settle = this.userQuestions.get(id)
            if (!settle) return
            this.userQuestions.delete(id)
            this.endUserWait(id)
            settle({ decision: 'abort' })
            this.cancelPendingRequests({
                completedReason: 'Question cancelled',
                rejectMessage: 'Question cancelled',
                decision: 'abort',
                filter: (_toolName, requestId) => requestId === id
            })
        }
        this.nativeAskIds.add(id)
        const answer = this.askUser(id, toolName, input, toolCallId)
        signal.addEventListener('abort', cancel, { once: true })
        try {
            if (signal.aborted) cancel()
            return await answer
        } finally {
            this.nativeAskIds.delete(id)
            signal.removeEventListener('abort', cancel)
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
            const answer = response.answers ? { decision, answers: response.answers } : { decision }
            const formatHistory = this.nativeAskIds.has(response.id) ? this.options.formatNativeQuestionHistory : undefined
            this.endUserWait(response.id)
            question(answer)
            pending.resolve()
            return {
                status: response.approved ? 'approved' : 'denied',
                decision,
                reason: response.reason,
                answers: formatHistory ? formatHistory(pending.input, answer) : response.answers
            }
        }
        const request = this.pendingBackendRequests.get(response.id)
        this.pendingBackendRequests.delete(response.id)
        const decision = response.decision ?? (response.approved ? 'approved' : 'denied')

        if (decision === 'abort' && request) {
            this.options.onCancelIssued?.()
            await this.backend.cancelPrompt(request.sessionId)
        }
        if (request) {
            await this.backend.respondToPermission(request.sessionId, request, mapDecisionToOutcome(request, decision))
        }
        this.endUserWait(response.id)
        pending.resolve()

        return {
            status: response.approved ? 'approved' : 'denied',
            decision,
            reason: response.reason
        }
    }

    protected onResponseReceived(response: PermissionResponseMessage): void {
        // cancelAll removes question resolvers before awaiting backend replies;
        // the base class's pending card can still exist during that window.
        if (!this.userQuestions.has(response.id) && this.isNativeQuestionId(response.id)) {
            throw new Error(PERMISSION_REQUEST_NOT_FOUND_MESSAGE)
        }
    }

    protected handleMissingPendingResponse(response: PermissionResponseMessage): void {
        if (this.isNativeQuestionId(response.id)) {
            throw new Error(PERMISSION_REQUEST_NOT_FOUND_MESSAGE)
        }
        logger.debug('[ACP] Permission response received for unknown request', response.id)
    }

    private isNativeQuestionId(id: string): boolean {
        const kind = this.usedIds.get(id)
        if (kind !== undefined) return kind === 'native'
        // A newly established DSH handler can receive a stale card from an
        // earlier process. The native bridge allocates these reserved v4 ids.
        return /^askuser-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/.test(id)
            && this.session.getMetadata()?.flavor === 'dsh'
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

    async cancelAll(reason: string, options?: { keepNativeQuestions?: boolean }): Promise<void> {
        // Questions first: answering them cannot fail, while a permission
        // reply can throw once the agent process is gone.
        const questions = Array.from(this.userQuestions.entries())
            .filter(([id]) => !(options?.keepNativeQuestions && this.nativeAskIds.has(id)))
        for (const [id, answer] of questions) {
            this.userQuestions.delete(id)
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
            decision: 'abort',
            filter: options?.keepNativeQuestions ? (_tool, id) => !this.nativeAskIds.has(id) : undefined
        })
    }
}
