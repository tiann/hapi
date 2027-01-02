import type { ApiSessionClient } from '@/api/apiSession';
import type { AgentBackend, FormElicitationRequest, FormElicitationResponse, PermissionRequest, PermissionResponse } from '@/agent/types';
import { ACP_REQUEST_ABORT_REASON } from '@/agent/types';
import { randomUUID } from 'node:crypto';
import { isObject } from '@hapi/protocol';
import type { PermissionModeOf, Flavors } from '@hapi/protocol/types';
import { deriveToolInput, deriveToolName } from '@/agent/utils';
import { logger } from '@/ui/logger';
import { settleRequestsOfPreviousAgentProcess } from '@/modules/common/permission/settleStaleRequests';
import {
    buildQuestionContent,
    parseQuestionSchema,
    QUESTION_DISPLAY_TOOL_NAME,
    toAskUserQuestionInput,
    type ElicitedQuestion
} from './opencodeQuestion';
import { acpPermissionOptions, chosenAcpOption, isAcpChoiceRequest } from '@/modules/common/permission/acpPermissionOptions';
import type { AcpSessionGrants } from '@/modules/common/permission/acpSessionGrants';
import {
    BasePermissionHandler,
    type AutoApprovalDecision,
    type PendingPermissionRequest,
    type PermissionCompletion
} from '@/modules/common/permission/BasePermissionHandler';

interface PermissionResponseMessage {
    id: string;
    approved: boolean;
    decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort';
    reason?: string;
    optionId?: string;
    answers?: Record<string, string[]> | Record<string, { answers: string[] }>;
}

type PendingQuestion = {
    questions: ElicitedQuestion[];
    settle: (response: FormElicitationResponse) => void;
};

function flattenAnswers(answers: PermissionResponseMessage['answers']): Record<string, string[]> {
    const flat: Record<string, string[]> = {};
    if (!isObject(answers)) return flat;
    for (const [key, value] of Object.entries(answers)) {
        if (Array.isArray(value)) {
            flat[key] = value.filter((entry): entry is string => typeof entry === 'string');
        } else if (isObject(value) && Array.isArray(value.answers)) {
            flat[key] = value.answers.filter((entry): entry is string => typeof entry === 'string');
        }
    }
    return flat;
}

function pickOptionId(
    request: PermissionRequest,
    preferredKinds: string[],
    options: { fallbackToFirst?: boolean } = {}
): string | null {
    for (const kind of preferredKinds) {
        const match = request.options.find((option) => option.kind === kind);
        if (match) {
            return match.optionId;
        }
    }
    if (options.fallbackToFirst === false) {
        return null;
    }
    return request.options.length > 0 ? request.options[0].optionId : null;
}

function mapDenialToOutcome(request: PermissionRequest): PermissionResponse {
    const optionId = pickOptionId(request, ['reject_once', 'reject_always'], { fallbackToFirst: false });
    return optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' };
}

function mapDecisionToOutcome(request: PermissionRequest, decision: PermissionResponseMessage['decision']): PermissionResponse {
    if (decision === 'abort') {
        return { outcome: 'cancelled' };
    }

    if (decision === 'approved_for_session') {
        const optionId = pickOptionId(request, ['allow_always', 'allow_once']);
        return optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' };
    }

    if (decision === 'approved') {
        const optionId = pickOptionId(request, ['allow_once', 'allow_always']);
        return optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' };
    }

    return mapDenialToOutcome(request);
}

export class OpencodePermissionHandler extends BasePermissionHandler<PermissionResponseMessage, void> {
    private readonly pendingBackendRequests = new Map<string, PermissionRequest>();
    private readonly pendingQuestions = new Map<string, PendingQuestion>();

    constructor(
        session: ApiSessionClient,
        private readonly backend: AgentBackend,
        private readonly getPermissionMode: () => PermissionModeOf<typeof Flavors.opencode> | undefined,
        private readonly sessionGrants?: AcpSessionGrants
    ) {
        super(session);
        settleRequestsOfPreviousAgentProcess(this.backend, session);
        this.backend.onPermissionRequest((request) => this.handlePermissionRequest(request));
        this.backend.onFormElicitation?.((request) => this.handleFormElicitation(request));
    }

    /**
     * OpenCode's `question` tool asks through a form elicitation, not a tool
     * permission. It is deliberately not routed through
     * `resolveAutoApprovalDecision`: a question has no allow/deny default, so
     * every permission mode (yolo included) waits for the human's answer.
     */
    private handleFormElicitation(request: FormElicitationRequest): Promise<FormElicitationResponse> {
        const { signal } = request;
        if (signal?.aborted) return Promise.resolve({ action: 'cancel' });
        const questions = parseQuestionSchema(request.requestedSchema);
        if (!questions) {
            logger.warn('[Opencode] Dismissing form elicitation with an unsupported schema');
            return Promise.resolve({ action: 'cancel' });
        }

        const id = request.requestId ?? request.toolCallId ?? `opencode-question-${randomUUID()}`;
        // A new form with the same id replaces the old one; the old one can no longer be answered.
        this.pendingQuestions.get(id)?.settle({ action: 'cancel' });

        return new Promise<FormElicitationResponse>((resolve) => {
            const settle = (response: FormElicitationResponse) => {
                if (this.pendingQuestions.get(id)?.settle === settle) {
                    this.pendingQuestions.delete(id);
                }
                signal?.removeEventListener('abort', onWithdrawn);
                resolve(response);
            };
            const onWithdrawn = () => {
                if (this.pendingQuestions.get(id)?.settle !== settle) return;
                this.pendingRequests.delete(id);
                settle({ action: 'cancel' });
                this.finalizeRequest(id, {
                    status: 'canceled',
                    decision: 'abort',
                    reason: signal?.reason === ACP_REQUEST_ABORT_REASON.connectionClosed
                        ? 'OpenCode connection closed'
                        : signal?.reason === ACP_REQUEST_ABORT_REASON.locallyCancelled
                            ? 'User aborted'
                            : 'OpenCode withdrew the question'
                });
            };
            signal?.addEventListener('abort', onWithdrawn, { once: true });
            this.pendingQuestions.set(id, { questions, settle });
            this.addPendingRequest(id, QUESTION_DISPLAY_TOOL_NAME, toAskUserQuestionInput(questions), {
                resolve: () => {},
                reject: () => settle({ action: 'cancel' })
            }, request.toolCallId ?? undefined);
            logger.debug(`[Opencode] Question form queued (${id})`);
        });
    }

    private completeQuestion(
        question: PendingQuestion,
        response: PermissionResponseMessage
    ): PermissionCompletion {
        const decision = response.decision ?? (response.approved ? 'approved' : 'denied');
        if (decision === 'denied' || decision === 'abort') {
            question.settle({ action: 'cancel' });
            return { status: 'denied', decision, reason: response.reason };
        }

        const answers = flattenAnswers(response.answers);
        const content = buildQuestionContent(question.questions, answers);
        if (!content) {
            question.settle({ action: 'cancel' });
            return { status: 'denied', decision: 'denied', reason: 'No answers were provided.' };
        }

        question.settle({ action: 'accept', content });
        return { status: 'approved', decision, answers };
    }

    private handlePermissionRequest(request: PermissionRequest): void {
        const toolName = deriveToolName({
            title: request.title,
            kind: request.kind,
            rawInput: request.rawInput
        });
        const toolInput = deriveToolInput(request);
        const mode = this.getPermissionMode() ?? 'default';

        const autoDecision = isAcpChoiceRequest(request)
            ? null
            : this.resolveAutoApprovalDecision(mode, toolName, request.toolCallId);
        if (autoDecision) {
            void this.autoApprove(request, toolName, toolInput, autoDecision);
            return;
        }

        if (mode === 'plan') {
            void this.denyForPlanMode(request, toolName, toolInput);
            return;
        }

        if (this.sessionGrants?.covers(request)) {
            void this.autoApprove(request, toolName, toolInput, 'approved');
            return;
        }

        this.pendingBackendRequests.set(request.id, request);
        this.addPendingRequest(request.id, toolName, toolInput, {
            resolve: () => {},
            reject: () => {}
        }, request.toolCallId, {
            choices: acpPermissionOptions(request, { lastingScope: 'permanent', abort: true }, this.sessionGrants)
        });

        logger.debug(`[Opencode] Permission request queued for ${toolName} (${request.id})`);
    }

    private async autoApprove(
        request: PermissionRequest,
        toolName: string,
        toolInput: unknown,
        decision: AutoApprovalDecision
    ): Promise<void> {
        const outcome = mapDecisionToOutcome(request, decision);
        await this.backend.respondToPermission(request.sessionId, request, outcome);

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
        }));

        logger.debug(`[Opencode] Auto-approved ${toolName} (${request.id}) mode=${decision}`);
    }

    private async denyForPlanMode(
        request: PermissionRequest,
        toolName: string,
        toolInput: unknown
    ): Promise<void> {
        const outcome = mapDenialToOutcome(request);
        await this.backend.respondToPermission(request.sessionId, request, outcome);

        const timestamp = Date.now();
        const status = outcome.outcome === 'selected' ? 'denied' : 'canceled';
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
        }));

        logger.debug(`[Opencode] Denied ${toolName} (${request.id}) in plan mode`);
    }

    protected async handlePermissionResponse(
        response: PermissionResponseMessage,
        pending: PendingPermissionRequest<void>
    ): Promise<PermissionCompletion> {
        const question = this.pendingQuestions.get(response.id);
        if (question) {
            this.pendingQuestions.delete(response.id);
            return this.completeQuestion(question, response);
        }

        const pendingRequest = this.pendingBackendRequests.get(response.id);
        if (pendingRequest) {
            this.pendingBackendRequests.delete(response.id);
        } else {
            logger.debug('[Opencode] Permission response missing backend request', response.id);
        }

        const chosen = pendingRequest ? chosenAcpOption(pendingRequest, response.optionId, this.getPermissionMode() === 'plan' ? undefined : this.sessionGrants) : null;
        const decision = chosen?.decision ?? response.decision ?? (response.approved ? 'approved' : 'denied');

        if (decision === 'abort' && pendingRequest) {
            await this.backend.cancelPrompt(pendingRequest.sessionId);
        }

        if (pendingRequest) {
            const outcome = chosen?.outcome ?? mapDecisionToOutcome(pendingRequest, decision);
            await this.backend.respondToPermission(pendingRequest.sessionId, pendingRequest, outcome);
        }

        pending.resolve();

        logger.debug(`[Opencode] Permission ${response.approved ? 'approved' : 'denied'} for ${pending.toolName}`);

        return {
            status: decision.startsWith('approved') ? 'approved' : 'denied',
            decision,
            reason: chosen?.reason ?? response.reason
        };
    }

    protected handleMissingPendingResponse(response: PermissionResponseMessage): void {
        logger.debug('[Opencode] Permission response received for unknown request', response.id);
    }

    hasPendingQuestions(): boolean {
        return this.pendingQuestions.size > 0;
    }

    async cancelAll(reason: string, { preserveQuestions = false } = {}): Promise<void> {
        const pending = Array.from(this.pendingBackendRequests.values());
        this.pendingBackendRequests.clear();

        for (const request of pending) {
            await this.backend.respondToPermission(request.sessionId, request, { outcome: 'cancelled' });
        }

        // Agent state updates can apply later, after one of these questions settles.
        const preservedQuestionIds = preserveQuestions ? new Set(this.pendingQuestions.keys()) : undefined;
        this.cancelPendingRequests({
            completedReason: reason,
            rejectMessage: reason,
            decision: 'abort',
            filter: preservedQuestionIds ? (_toolName, id) => !preservedQuestionIds.has(id) : undefined
        });
    }
}
