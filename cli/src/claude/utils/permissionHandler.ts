/**
 * Permission Handler for canCallTool integration
 * 
 * Replaces the MCP permission server with direct SDK integration.
 * Handles tool permission requests, responses, and state management.
 */

import { buildAskUserQuestionUpdatedInput } from './askUserQuestionAnswers';
import { logger } from "@/lib";
import { SDKAssistantMessage, SDKMessage, SDKUserMessage } from "../sdk";
import { PermissionResult } from "../sdk/types";
import { PLAN_FAKE_REJECT, PLAN_FAKE_RESTART } from "../sdk/prompts";
import { Session } from "../session";
import { deepEqual } from "@/utils/deepEqual";
import { getToolName } from "./getToolName";
import { EnhancedMode, PermissionMode } from "../loop";
import { getToolDescriptor } from "./getToolDescriptor";
import { delay } from "@/utils/time";
import { isObject } from "@hapi/protocol";
import { PERMISSION_REQUEST_NOT_FOUND_MESSAGE } from "@hapi/protocol/rpcMethods";
import {
    BasePermissionHandler,
    type PendingPermissionRequest,
    type PermissionCompletion
} from "@/modules/common/permission/BasePermissionHandler";
import { hapiPermissionOption } from "@/modules/common/permission/permissionOptions";
import type { PermissionOption } from "@hapi/protocol/schemas";
import type { PermissionRule } from "./localPermissionProtocol";
import { describeRule, serializeRule, suggestedAllowRules } from "./permissionRules";

interface PermissionResponse {
    id: string;
    approved: boolean;
    reason?: string;
    mode?: PermissionMode;
    allowTools?: string[];
    /** The chosen entry of the request's `options`; absent from clients that do not show them. */
    optionId?: string;
    answers?: Record<string, string[]> | Record<string, { answers: string[] }>;
    receivedAt?: number;
}

const PLAN_EXIT_MODES: PermissionMode[] = ['default', 'acceptEdits', 'auto', 'bypassPermissions'];

function isAskUserQuestionToolName(toolName: string): boolean {
    return toolName === 'AskUserQuestion' || toolName === 'ask_user_question';
}

function isRequestUserInputToolName(toolName: string): boolean {
    return toolName === 'request_user_input';
}

function isQuestionToolName(toolName: string): boolean {
    return isAskUserQuestionToolName(toolName) || isRequestUserInputToolName(toolName);
}

function formatAskUserQuestionAnswers(answers: Record<string, string[]> | Record<string, { answers: string[] }>, input: unknown): string {
    // Normalize nested format to flat format for display
    const flatAnswers: Record<string, string[]> = {};
    for (const [key, value] of Object.entries(answers)) {
        if (Array.isArray(value)) {
            flatAnswers[key] = value;
        } else if (value && typeof value === 'object' && 'answers' in value) {
            flatAnswers[key] = value.answers;
        }
    }

    const questions = (() => {
        if (!isObject(input)) return null;
        const raw = input.questions;
        if (!Array.isArray(raw)) return null;
        return raw.filter((q) => isObject(q));
    })();

    const keys = Object.keys(flatAnswers).sort((a, b) => {
        const aNum = Number.parseInt(a, 10);
        const bNum = Number.parseInt(b, 10);
        if (Number.isFinite(aNum) && Number.isFinite(bNum)) return aNum - bNum;
        if (Number.isFinite(aNum)) return -1;
        if (Number.isFinite(bNum)) return 1;
        return a.localeCompare(b);
    });

    const lines = keys.map((key) => {
        const idx = Number.parseInt(key, 10);
        const q = questions && Number.isFinite(idx) ? questions[idx] : null;
        const header = q && typeof q.header === 'string' && q.header.trim().length > 0
            ? q.header.trim()
            : Number.isFinite(idx)
                ? `Question ${idx + 1}`
                : `Question ${key}`;
        const value = flatAnswers[key] ?? [];
        const joined = value.map((v) => String(v)).filter((v) => v.trim().length > 0).join(', ');
        return `${header}: ${joined || '(no answer)'}`;
    });

    const rawJson = (() => {
        try {
            return JSON.stringify(answers);
        } catch {
            return null;
        }
    })();

    const body = lines.length > 0 ? lines.join('\n') : '(no answers)';
    return rawJson
        ? `User answered:\n${body}\n\nRaw answers JSON:\n${rawJson}`
        : `User answered:\n${body}`;
}

/**
 * Build updated input for request_user_input tool
 * The answers format is nested: { answers: { [id]: { answers: string[] } } }
 */
function buildRequestUserInputUpdatedInput(input: unknown, answers: unknown): Record<string, unknown> {
    if (!isObject(input)) {
        return { answers };
    }

    return {
        ...input,
        answers
    };
}

const ALLOW_RULES_ID = hapiPermissionOption('allow_rules').id;
const ALLOW_SAME_REQUEST_ID = hapiPermissionOption('allow_same_request').id;
const ALLOW_EDITS_ID = hapiPermissionOption('allow_edits').id;

function buildPermissionOptions(toolName: string, rules: PermissionRule[], mode: PermissionMode): PermissionOption[] | undefined {
    if (isQuestionToolName(toolName)) return undefined;
    return [
        hapiPermissionOption('allow'),
        ...(rules.length > 0
            ? [hapiPermissionOption('allow_rules', { rules: rules.map(describeRule) })]
            : toolName === 'Bash' && mode !== 'plan' ? [hapiPermissionOption('allow_same_request')] : []),
        ...(getToolDescriptor(toolName).edit ? [hapiPermissionOption('allow_edits')] : []),
        hapiPermissionOption('deny')
    ];
}

// Backstop for tool calls whose result never shows up in the stream.
const MAX_TRACKED_TOOL_CALLS = 1000;

function isExitPlanModeToolName(name: string): boolean {
    return name === 'exit_plan_mode' || name === 'ExitPlanMode';
}

export class PermissionHandler extends BasePermissionHandler<PermissionResponse, PermissionResult> {
    // Tool calls that have not produced a result yet. Finished calls are
    // dropped in onMessage(); keeping them would retain every tool input
    // (file contents for Write/Edit) for the lifetime of the session.
    private toolCalls: { id: string, name: string, input: any, used: boolean }[] = [];
    // Outlives the toolCalls entry: isAborted() is asked about a call only
    // after its tool_result has already dropped it.
    private exitPlanModeToolCallIds = new Set<string>();
    private responses = new Map<string, PermissionResponse>();
    private session: Session;
    private allowedTools = new Set<string>();
    private allowedBashLiterals = new Set<string>();
    private allowedBashPrefixes = new Set<string>();
    // Rules offered by each pending request, and the ones the user granted.
    private offeredRules = new Map<string, PermissionRule[]>();
    private grantedRules = new Set<string>();
    private steerDenied = new Set<string>();
    private onPermissionRequestCallback?: (toolCallId: string) => void;

    constructor(session: Session) {
        super(session.client);
        this.session = session;
    }

    // Read from the session so mid-turn updates via SetSessionConfig RPC
    // (which writes through session.setPermissionMode) are picked up by the
    // next canCallTool check. Previously this was a stored field updated
    // only on batch boundaries, so web dropdown changes during a turn were
    // silently ignored — see issue #735.
    private get permissionMode(): PermissionMode {
        return this.session.getPermissionMode() ?? 'default';
    }

    /**
     * Set callback to trigger when permission request is made
     */
    setOnPermissionRequest(callback: (toolCallId: string) => void) {
        this.onPermissionRequestCallback = callback;
    }

    handleModeChange(mode: PermissionMode) {
        this.session.setPermissionMode(mode);
    }

    /**
     * Handler response
     */
    protected async handlePermissionResponse(
        response: PermissionResponse,
        pending: PendingPermissionRequest<PermissionResult>
    ): Promise<PermissionCompletion> {
        const completion: PermissionCompletion = {
            status: response.approved ? 'approved' : 'denied',
            reason: response.reason,
            mode: response.mode,
            allowTools: response.allowTools,
            answers: response.answers
        };

        // Update allowed tools
        if (response.allowTools && response.allowTools.length > 0) {
            response.allowTools.forEach(tool => {
                if (isQuestionToolName(tool)) {
                    return;
                }
                if (tool.startsWith('Bash(') || tool === 'Bash') {
                    this.parseBashPermission(tool);
                } else {
                    this.allowedTools.add(tool);
                }
            });
        }

        if (response.optionId === ALLOW_SAME_REQUEST_ID) {
            this.allowedBashLiterals.add((pending.input as { command: string }).command);
        }

        // Update permission mode
        if (response.mode) {
            this.session.setPermissionMode(response.mode);
        }

        if (response.approved) {
            this.approveNewlyAllowedRequests();
        }

        // Handle ask_user_question
        if (isAskUserQuestionToolName(pending.toolName)) {
            const answers = response.answers ?? {};
            if (Object.keys(answers).length === 0) {
                pending.resolve({ behavior: 'deny', message: 'No answers were provided.' });
                completion.status = 'denied';
                completion.reason = completion.reason ?? 'No answers were provided.';
            } else {
                pending.resolve({
                    behavior: 'allow',
                    updatedInput: buildAskUserQuestionUpdatedInput(pending.input, answers)
                });
            }
            return completion;
        }

        // Handle request_user_input
        if (isRequestUserInputToolName(pending.toolName)) {
            const answers = response.answers ?? {};
            if (Object.keys(answers).length === 0) {
                pending.resolve({ behavior: 'deny', message: 'No answers were provided.' });
                completion.status = 'denied';
                completion.reason = completion.reason ?? 'No answers were provided.';
            } else {
                pending.resolve({
                    behavior: 'allow',
                    updatedInput: buildRequestUserInputUpdatedInput(pending.input, answers)
                });
            }
            return completion;
        }

        if (pending.toolName === 'exit_plan_mode' || pending.toolName === 'ExitPlanMode') {
            // Handle exit_plan_mode specially
            logger.debug('Plan mode result received', response);
            if (response.approved) {
                logger.debug('Plan approved - injecting PLAN_FAKE_RESTART');
                // Inject the approval message at the beginning of the queue
                if (response.mode && PLAN_EXIT_MODES.includes(response.mode)) {
                    this.session.queue.unshift(PLAN_FAKE_RESTART, { permissionMode: response.mode });
                } else {
                    this.session.queue.unshift(PLAN_FAKE_RESTART, { permissionMode: 'default' });
                }
                pending.resolve({ behavior: 'deny', message: PLAN_FAKE_REJECT });
            } else {
                pending.resolve({ behavior: 'deny', message: response.reason || 'Plan rejected' });
            }
            return completion;
        }

        // Handle default case for all other tools
        const grantedRules = response.optionId === ALLOW_RULES_ID ? this.offeredRules.get(response.id) ?? [] : [];
        grantedRules.forEach((rule) => this.grantedRules.add(serializeRule(rule)));
        const result: PermissionResult = response.approved
            ? {
                behavior: 'allow',
                updatedInput: (pending.input as Record<string, unknown>) || {},
                ...(grantedRules.length > 0 ? {
                    updatedPermissions: [{ type: 'addRules', rules: grantedRules, behavior: 'allow', destination: 'session' }]
                } : {})
            }
            : { behavior: 'deny', message: response.reason || `The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.` };

        pending.resolve(result);
        return completion;
    }

    /**
     * Claude can ask about several calls at once. After an approval, release the
     * waiting requests that session grants or the current mode now cover,
     * including a mode picked while they waited.
     */
    private approveNewlyAllowedRequests(): void {
        for (const [id, pending] of this.pendingRequests) {
            // A plan always needs its own answer.
            if (isExitPlanModeToolName(pending.toolName)) continue;
            const decision = this.decideWithoutAsking(pending.toolName, pending.input);
            if (!decision) continue;
            this.pendingRequests.delete(id);
            pending.resolve(decision);
            this.finalizeRequest(id, { status: 'approved' });
        }
    }

    /**
     * Decide a call from the session grants and permission mode; null means ask the user
     */
    private decideWithoutAsking(toolName: string, input: unknown): PermissionResult | null {
        const isQuestionTool = isQuestionToolName(toolName);

        // Check if tool is explicitly allowed
        if (!isQuestionTool && toolName === 'Bash') {
            const inputObj = input as { command?: string };
            // A command remembered while editing must not answer for the user in plan mode.
            if (inputObj?.command && this.permissionMode !== 'plan') {
                // Check literal matches
                if (this.allowedBashLiterals.has(inputObj.command)) {
                    return { behavior: 'allow', updatedInput: input as Record<string, unknown> };
                }
                // Check prefix matches
                for (const prefix of this.allowedBashPrefixes) {
                    if (prefix.length > 0 && inputObj.command.startsWith(prefix)) {
                        return { behavior: 'allow', updatedInput: input as Record<string, unknown> };
                    }
                }
            }
        } else if (!isQuestionTool && this.allowedTools.has(toolName)) {
            return { behavior: 'allow', updatedInput: input as Record<string, unknown> };
        }

        // Calculate descriptor
        const descriptor = getToolDescriptor(toolName);

        //
        // Handle special cases
        //

        if (!isQuestionTool && this.permissionMode === 'bypassPermissions') {
            // In bypassPermissions (YOLO) mode, exit_plan_mode needs special
            // handling: inject PLAN_FAKE_RESTART so the agent continues after
            // the plan, rather than stalling and waiting for user input.
            if (toolName === 'exit_plan_mode' || toolName === 'ExitPlanMode') {
                logger.debug('Plan mode exit in bypassPermissions — injecting PLAN_FAKE_RESTART');
                this.session.queue.unshift(PLAN_FAKE_RESTART, { permissionMode: this.permissionMode });
                return { behavior: 'deny', message: PLAN_FAKE_REJECT };
            }
            return { behavior: 'allow', updatedInput: input as Record<string, unknown> };
        }

        if (!isQuestionTool && this.permissionMode === 'acceptEdits' && descriptor.edit) {
            return { behavior: 'allow', updatedInput: input as Record<string, unknown> };
        }

        return null;
    }

    /**
     * Creates the canCallTool callback for the SDK
     */
    handleToolCall = async (toolName: string, input: unknown, mode: EnhancedMode, options: { signal: AbortSignal; toolUseId?: string; permissionSuggestions?: unknown }): Promise<PermissionResult> => {
        const decision = this.decideWithoutAsking(toolName, input);
        if (decision) {
            return decision;
        }

        //
        // Approval flow
        //

        // Prefer the id Claude sends. Matching on the input is only a fallback for
        // builds that omit it: Claude fills in schema defaults before asking (e.g.
        // AskUserQuestion's multiSelect), so the input can differ from the
        // transcript's tool_use block (hapi#1740).
        let toolCallId = options.toolUseId ?? this.resolveToolCallId(toolName, input);
        if (!toolCallId) { // What if we got permission before tool call
            await delay(1000);
            toolCallId = this.resolveToolCallId(toolName, input);
            if (!toolCallId) {
                throw new Error(`Could not resolve tool call ID for ${toolName}`);
            }
            // Claude may have withdrawn the request during the wait.
            if (options.signal.aborted) {
                throw new Error('Permission request aborted');
            }
        }
        return this.handlePermissionRequest(toolCallId, toolName, input, options.signal, suggestedAllowRules(options.permissionSuggestions));
    }

    /**
     * Handles individual permission requests
     */
    private async handlePermissionRequest(
        id: string,
        toolName: string,
        input: unknown,
        signal: AbortSignal,
        rules: PermissionRule[]
    ): Promise<PermissionResult> {
        this.offeredRules.set(id, rules);
        return new Promise<PermissionResult>((resolve, reject) => {
            // Set up abort signal handling
            const abortHandler = () => {
                this.pendingRequests.delete(id);
                this.offeredRules.delete(id);
                // Mirrors cancelPendingRequests' session-level cancel path: without
                // this, a per-request abort (e.g. Claude sending a
                // control_cancel_request) leaves the request live in agentState, so
                // a later answer still passes the hub's requests[id] check and
                // reaches handleMissingPendingResponse below instead of being
                // rejected up front (hapi#1735).
                this.finalizeRequest(id, {
                    status: 'canceled',
                    reason: 'Permission request aborted'
                });
                reject(new Error('Permission request aborted'));
            };
            signal.addEventListener('abort', abortHandler, { once: true });

            // Store the pending request
            this.addPendingRequest(id, toolName, input, {
                resolve: (result: PermissionResult) => {
                    signal.removeEventListener('abort', abortHandler);
                    this.offeredRules.delete(id);
                    resolve(result);
                },
                reject: (error: Error) => {
                    signal.removeEventListener('abort', abortHandler);
                    this.offeredRules.delete(id);
                    reject(error);
                }
            }, undefined, { inputInTranscript: true, choices: buildPermissionOptions(toolName, rules, this.permissionMode) });

            logger.debug(`Permission request sent for tool call ${id}: ${toolName}`);
        });
    }


    /**
     * Parses Bash permission strings into literal and prefix sets
     */
    private parseBashPermission(permission: string): void {
        // Ignore plain "Bash"
        if (permission === 'Bash') {
            return;
        }

        // Match Bash(command) or Bash(command:*)
        const bashPattern = /^Bash\((.+?)\)$/;
        const match = permission.match(bashPattern);
        
        if (!match) {
            return;
        }

        const command = match[1];
        
        // Check if it's a prefix pattern (ends with :*)
        if (command.endsWith(':*')) {
            const prefix = command.slice(0, -2); // Remove :*
            if (prefix.length === 0) {
                return;
            }
            this.allowedBashPrefixes.add(prefix);
        } else {
            // Literal match
            this.allowedBashLiterals.add(command);
        }
    }

    /**
     * Resolves tool call ID based on tool name and input, for requests without a tool_use_id
     */
    private resolveToolCallId(name: string, args: any): string | null {
        // Search in reverse (most recent first)
        for (let i = this.toolCalls.length - 1; i >= 0; i--) {
            const call = this.toolCalls[i];
            if (call.name === name && deepEqual(call.input, args)) {
                if (call.used) {
                    return null;
                }
                // Found unused match - mark as used and return
                call.used = true;
                return call.id;
            }
        }

        return null;
    }

    /**
     * Handles messages to track tool calls
     */
    onMessage(message: SDKMessage): void {
        if (message.type === 'assistant') {
            const assistantMsg = message as SDKAssistantMessage;
            if (assistantMsg.message && assistantMsg.message.content) {
                for (const block of assistantMsg.message.content) {
                    if (block.type === 'tool_use') {
                        this.toolCalls.push({
                            id: block.id!,
                            name: block.name!,
                            input: block.input,
                            used: false
                        });
                        if (isExitPlanModeToolName(block.name!)) {
                            this.exitPlanModeToolCallIds.add(block.id!);
                        }
                        if (this.toolCalls.length > MAX_TRACKED_TOOL_CALLS) {
                            this.toolCalls.shift();
                        }
                    }
                }
            }
        }
        if (message.type === 'user') {
            const userMsg = message as SDKUserMessage;
            if (userMsg.message && userMsg.message.content && Array.isArray(userMsg.message.content)) {
                for (const block of userMsg.message.content) {
                    if (block.type === 'tool_result' && block.tool_use_id) {
                        this.forgetFinishedToolCall(block.tool_use_id);
                    }
                }
            }
        }
    }

    /**
     * Drops a finished tool call, plus older calls with the same name and
     * input. resolveToolCallId() scans newest-first and stops at the first
     * match, so those older calls could never be resolved again anyway.
     */
    private forgetFinishedToolCall(toolCallId: string): void {
        const index = this.toolCalls.findIndex(tc => tc.id === toolCallId);
        if (index === -1) {
            return;
        }
        const finished = this.toolCalls[index];
        this.toolCalls = this.toolCalls.filter((call, i) => {
            if (i === index) {
                return false;
            }
            return i > index || call.name !== finished.name || !deepEqual(call.input, finished.input);
        });
    }

    /**
     * Checks if a tool call is rejected
     */
    isAborted(toolCallId: string): boolean {
        // A steer denial must keep the turn running so Claude reads the steer
        if (this.steerDenied.has(toolCallId)) {
            return false;
        }

        // If tool not approved, it's aborted
        if (this.responses.get(toolCallId)?.approved === false) {
            return true;
        }

        // Always abort exit_plan_mode
        if (this.exitPlanModeToolCallIds.has(toolCallId)) {
            return true;
        }

        // Tool call is not aborted
        return false;
    }

    hasPendingRequests(): boolean {
        return this.pendingRequests.size > 0;
    }

    /**
     * Deny every pending request so a steered message can reach Claude, which
     * only folds steers in at a tool boundary that a pending request blocks.
     * isAborted() reports these as not aborted, so the turn keeps running.
     */
    denyPendingForSteer(): void {
        const reason = 'The user sent a new message instead of answering. Read it and continue from there.';
        for (const [id, pending] of this.pendingRequests) {
            this.pendingRequests.delete(id);
            this.steerDenied.add(id);
            pending.resolve({ behavior: 'deny', message: reason });
            this.finalizeRequest(id, { status: 'denied', reason });
        }
    }

    /** Granted rules in the form Claude's settings use, to hand to the next process. */
    getGrantedRules(): string[] {
        return [...this.grantedRules];
    }

    /** Drops what the user allowed for the conversation, when that conversation ends. */
    forgetGrants(): void {
        this.grantedRules.clear();
        this.allowedTools.clear();
        this.allowedBashLiterals.clear();
        this.allowedBashPrefixes.clear();
    }

    /**
     * Resets the state of one Claude process. Grants stay: an abort or a model
     * change restarts the process within the same conversation.
     */
    reset(): void {
        this.toolCalls = [];
        this.exitPlanModeToolCallIds.clear();
        this.steerDenied.clear();
        this.responses.clear();

        this.cancelPendingRequests({
            completedReason: 'Session switched to local mode',
            rejectMessage: 'Session reset'
        });
    }

    /**
     * Gets the responses map (for compatibility with existing code)
     */
    getResponses(): Map<string, PermissionResponse> {
        return this.responses;
    }

    protected handleMissingPendingResponse(_response: PermissionResponse): void {
        // Thrown (not just logged) so the RPC caller sees a real error instead
        // of a silent no-op: RpcHandlerManager.handleRequest catches this and
        // returns it as `{ error: message }`, which the hub's RpcGateway now
        // turns into a 409 for the operator instead of accepting a doomed
        // answer with no feedback (hapi#1735). The message is the shared
        // PERMISSION_REQUEST_NOT_FOUND_MESSAGE constant so the hub can match
        // on it specifically rather than treating any error here as "not found".
        logger.debug(PERMISSION_REQUEST_NOT_FOUND_MESSAGE);
        throw new Error(PERMISSION_REQUEST_NOT_FOUND_MESSAGE);
    }

    protected onResponseReceived(response: PermissionResponse): void {
        logger.debug(`Permission response: ${JSON.stringify(response)}`);
        if (response.optionId === ALLOW_EDITS_ID) {
            response.mode = 'acceptEdits';
        }
        this.responses.set(response.id, { ...response, receivedAt: Date.now() });
    }

    protected onRequestRegistered(toolCallId: string): void {
        if (this.onPermissionRequestCallback) {
            this.onPermissionRequestCallback(toolCallId);
        }
    }
}
