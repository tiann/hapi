import type { AgentBackend, PermissionRequest, PermissionResponse } from './types';
import type { AgentState, SessionPermissionMode } from '@/api/types';
import type { ApiSessionClient } from '@/api/apiSession';
import { logger } from '@/ui/logger';
import { deriveToolInput, deriveToolName, sanitizePermissionToolInput } from '@/agent/utils';
import { RPC_METHODS } from '@hapi/protocol/rpcMethods';
import { settleRequestsOfPreviousAgentProcess } from '@/modules/common/permission/settleStaleRequests';
import { acpPermissionOptions, chosenAcpOption, isAcpChoiceRequest, type ChosenAcpOption } from '@/modules/common/permission/acpPermissionOptions';
import type { AcpSessionGrants } from '@/modules/common/permission/acpSessionGrants';
import {
    resolveToolAutoApprovalDecision,
    type AutoApprovalContext,
    type AutoApprovalDecision
} from '@/modules/common/permission/BasePermissionHandler';

interface PermissionResponseMessage {
    id: string;
    approved: boolean;
    decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort';
    optionId?: string;
}

function pickOptionId(
    request: PermissionRequest,
    preferredKinds: string[],
    options?: { fallbackToFirst?: boolean }
): string | null {
    for (const kind of preferredKinds) {
        const match = request.options.find((option) => option.kind === kind);
        if (match) return match.optionId;
    }
    if (options?.fallbackToFirst === false) {
        return null;
    }
    return request.options.length > 0 ? request.options[0].optionId : null;
}

export class PermissionAdapter {
    private readonly pendingRequests = new Map<string, PermissionRequest>();

    constructor(
        private readonly session: ApiSessionClient,
        private readonly backend: AgentBackend,
        private readonly getPermissionMode?: () => SessionPermissionMode | undefined,
        private readonly interceptPermissionResponse?: (response: PermissionResponseMessage) => Promise<boolean>,
        /**
         * Cursor overlay path: ACP titles alone are not MCP provenance. The
         * launcher supplies trusted context only for the exact per-session
         * `hapi_<sessionId>_display_links` tool it installed.
         */
        private readonly getAutoApprovalContext?: (toolName: string) => AutoApprovalContext | undefined,
        /** Pass the same grants to every adapter of one conversation: Cursor relaunches in place. */
        private readonly sessionGrants?: AcpSessionGrants
    ) {
        settleRequestsOfPreviousAgentProcess(this.backend, this.session);
        this.backend.onPermissionRequest((request) => this.handlePermissionRequest(request));
        this.session.rpcHandlerManager.registerHandler<PermissionResponseMessage, void>(
            RPC_METHODS.Permission,
            async (message) => {
                // The interceptor and the reply below both act on `decision`.
                const pending = this.pendingRequests.get(message.id);
                const chosen = pending ? chosenAcpOption(pending, message.optionId, this.usableGrants()) : null;
                const response = chosen ? { ...message, decision: chosen.decision } : message;
                if (this.interceptPermissionResponse) {
                    const handled = await this.interceptPermissionResponse(response);
                    if (handled) {
                        return;
                    }
                }
                await this.handlePermissionResponse(response, chosen);
            }
        );
    }

    private usableGrants(): AcpSessionGrants | undefined {
        return this.getPermissionMode?.() === 'plan' ? undefined : this.sessionGrants;
    }

    private handlePermissionRequest(request: PermissionRequest): void {
        const toolName = deriveToolName({
            title: request.title,
            kind: request.kind,
            rawInput: request.rawInput
        });
        const input = sanitizePermissionToolInput(toolName, deriveToolInput(request));
        const mode = this.getPermissionMode?.();
        const autoDecision = isAcpChoiceRequest(request) ? null : resolveToolAutoApprovalDecision(
            mode,
            toolName,
            request.toolCallId,
            undefined,
            this.getAutoApprovalContext?.(toolName)
        );

        if (autoDecision) {
            void this.autoApproveRequest(request, toolName, input, autoDecision);
            return;
        }

        const sessionGrants = this.usableGrants();
        if (sessionGrants?.covers(request)) {
            void this.autoApproveRequest(request, toolName, input, 'approved');
            return;
        }

        this.pendingRequests.set(request.id, request);
        const options = acpPermissionOptions(request, { lastingScope: 'permanent', abort: true }, sessionGrants);

        this.session.updateAgentState((currentState) => ({
            ...currentState,
            requests: {
                ...currentState.requests,
                [request.id]: {
                    tool: toolName,
                    toolCallId: request.toolCallId,
                    arguments: input,
                    ...(options.length > 0 ? { options } : {}),
                    createdAt: Date.now()
                }
            }
        }));

        logger.debug(`[ACP] Permission request queued: ${toolName} (${request.id})`);
    }

    private async autoApproveRequest(
        request: PermissionRequest,
        toolName: string,
        input: unknown,
        decision: AutoApprovalDecision
    ): Promise<void> {
        const optionId = pickOptionId(
            request,
            decision === 'approved_for_session'
                ? ['allow_always', 'allow_once']
                : ['allow_once', 'allow_always'],
            { fallbackToFirst: false }
        );

        const outcome: PermissionResponse = optionId
            ? { outcome: 'selected', optionId }
            : { outcome: 'cancelled' };

        await this.backend.respondToPermission(request.sessionId, request, outcome);

        const timestamp = Date.now();
        const status = outcome.outcome === 'selected' ? 'approved' : 'canceled';

        this.session.updateAgentState((currentState) => ({
            ...currentState,
            completedRequests: {
                ...currentState.completedRequests,
                [request.id]: {
                    tool: toolName,
                    toolCallId: request.toolCallId,
                    arguments: input,
                    createdAt: timestamp,
                    completedAt: timestamp,
                    status,
                    decision: outcome.outcome === 'selected' ? decision : 'abort'
                }
            }
        } satisfies AgentState));

        logger.debug(
            `[ACP] Auto-${outcome.outcome === 'selected' ? 'approved' : 'cancelled'} ` +
            `${toolName} (${request.id}) with decision=${decision}`
        );
    }

    private async handlePermissionResponse(
        response: PermissionResponseMessage,
        chosen?: ChosenAcpOption | null
    ): Promise<void> {
        const pending = this.pendingRequests.get(response.id);
        if (!pending) {
            logger.debug('[ACP] Permission response received for unknown request', response.id);
            return;
        }

        this.pendingRequests.delete(response.id);

        const decision = response.decision ?? (response.approved ? 'approved' : 'denied');
        const toolName = deriveToolName({
            title: pending.title,
            kind: pending.kind,
            rawInput: pending.rawInput
        });
        const toolInput = sanitizePermissionToolInput(toolName, deriveToolInput(pending));

        const outcome = chosen?.outcome ?? this.mapDecisionToOutcome(pending, decision);
        if (decision === 'abort') {
            await this.backend.cancelPrompt(pending.sessionId);
            await this.backend.respondToPermission(pending.sessionId, pending, { outcome: 'cancelled' });
            await this.cancelAll('User aborted');
        } else if (outcome) {
            await this.backend.respondToPermission(pending.sessionId, pending, outcome);
        }

        this.session.updateAgentState((currentState) => {
            const requestEntry = currentState.requests?.[response.id];
            const { [response.id]: _, ...remaining } = currentState.requests ?? {};

            const status = decision.startsWith('approved') ? 'approved' : 'denied';

            return {
                ...currentState,
                requests: remaining,
                completedRequests: {
                    ...currentState.completedRequests,
                    [response.id]: {
                        tool: toolName,
                        toolCallId: pending.toolCallId,
                        arguments: toolInput,
                        createdAt: requestEntry?.createdAt ?? Date.now(),
                        completedAt: Date.now(),
                        status,
                        decision,
                        ...(chosen?.reason ? { reason: chosen.reason } : {})
                    }
                }
            } satisfies AgentState;
        });

        logger.debug(`[ACP] Permission ${response.approved ? 'approved' : 'denied'} for ${toolName}`);
    }

    private mapDecisionToOutcome(
        request: PermissionRequest,
        decision: 'approved' | 'approved_for_session' | 'denied' | 'abort'
    ): PermissionResponse | null {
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

        const optionId = pickOptionId(request, ['reject_once', 'reject_always'], { fallbackToFirst: false });
        return optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' };
    }

    async cancelAll(reason: string): Promise<void> {
        const pending = Array.from(this.pendingRequests.values());
        this.pendingRequests.clear();

        for (const request of pending) {
            await this.backend.respondToPermission(request.sessionId, request, { outcome: 'cancelled' });
        }

        this.session.updateAgentState((currentState) => {
            const pendingRequests = currentState.requests ?? {};
            const completedRequests = { ...currentState.completedRequests };

            for (const [id, request] of Object.entries(pendingRequests)) {
                completedRequests[id] = {
                    ...request,
                    completedAt: Date.now(),
                    status: 'canceled',
                    reason,
                    decision: 'abort'
                };
            }

            return {
                ...currentState,
                requests: {},
                completedRequests
            };
        });
    }
}
