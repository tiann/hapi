import React from 'react';
import { randomUUID } from 'node:crypto';
import type { RawJSONLines } from '@/claude/types';
import { statSync, watch, type BigIntStats, type FSWatcher } from 'node:fs';
import { RPC_METHODS, splitAgyModelSelection, isPermissionModeAvailableForSession } from '@hapi/protocol';
import type { ForkConversationRpcResult } from '@hapi/protocol/apiTypes';
import type { PermissionMode as ProtocolPermissionMode } from '@hapi/protocol/types';
import { getBuiltinSlashCommands, mergeSlashCommands } from '@hapi/protocol/slashCommands';
import { logger } from '@/ui/logger';
import { hashObject } from '@/utils/deterministicJson';
import { RemoteModeDisplay } from '@/ui/ink/RemoteModeDisplay';
import { convertAgentMessage } from '@/agent/messageConverter';
import { GenerationClock } from '@/agent/generationClock';
import type { RoundSegment } from '@hapi/protocol/schemas';
import { createAcpSessionTitleSync, registerAcpSessionTitleSync, type AcpSessionTitleController } from '@/agent/acpSessionTitle';
import type { AgentMessage, FormElicitationRequest, FormElicitationResponse, McpServerStdio, PermissionRequest, PromptContent } from '@/agent/types';
import { formatAcpImageEchoToken, type AcpAvailableCommand, type AcpSdkBackend } from '@/agent/backends/acp';
import { isAcpIndeterminateError } from '@/agent/backends/acp/AcpStdioTransport';
import { toAcpMcpServers } from '@/agent/backends/acp/toAcpMcpServers';
import { buildHapiMcpBridge, type HapiMcpBridge } from '@/codex/utils/buildHapiMcpBridge';
import type { HapiMcpToolName } from '@/claude/utils/startHappyServer';
import { AcpPermissionHandler } from '@/modules/common/permission/AcpPermissionHandler';
import { AcpSessionGrants } from '@/modules/common/permission/acpSessionGrants';
import type { AutoApprovalDecision } from '@/modules/common/permission/BasePermissionHandler';
import {
    listSlashCommands,
    type ListSlashCommandsResponse,
    type SlashCommand
} from '@/modules/common/slashCommands';
import { reserveQueuedSteer } from '@/modules/common/remote/reserveQueuedSteer';
import {
    RemoteLauncherBase,
    type RemoteLauncherDisplayContext,
    type RemoteLauncherExitReason
} from '@/modules/common/remote/RemoteLauncherBase';
import { waitForAcpShutdownSettlement } from '@/modules/common/remote/settleAcpLauncherShutdown';
import type { SessionEffort, SessionModel } from '@/api/types';
import { AGY_AUTO_NOT_OFFERED_MESSAGE, type AgySession } from './session';
import { parseToolCallLifetimeId } from '@/agent/backends/acp/toolCallLifetimes';
import { AGY_BACKGROUND_COMMAND_RESULT, mapAgyToolCall, mapAgyToolResult } from './agyToolCards';
import { formatAgySwarmBoard, parseAgySwarmBoardCommand } from './agySwarmBoard';
import {
    AGY_WAKEUP_CONTINUE_PROMPT,
    addAgyUsage,
    advanceAgyTurnTranscriptCursor,
    agyTerminalPlannerEndIndex,
    agyTranscriptPaths,
    buildAgyBackgroundCompletionToolResult,
    buildAgyBackgroundKilledToolResult,
    convertAgyReactiveSteps,
    defaultAgyBrainDir,
    extractAgyBackgroundCommandRecords,
    extractAgyBackgroundTaskId,
    extractKilledBackgroundTasks,
    inspectAgyReactiveSteps,
    inspectSyntheticBackgroundCommandMatch,
    isAgyTurnDoneInTranscript,
    isAgyStepContentTruncated,
    matchAgyBackgroundTaskId,
    matchesBackgroundTaskId,
    parseCompletedBackgroundTasks,
    readAgyTranscriptStepsAfter,
    readFreshAgyTranscriptLatestStepIndex,
    readFreshAgyTranscriptStepsAfter,
    readLatestAgyTranscriptStepIndex,
    resolveAgyBackgroundTaskIds,
    settleCompletedBackgroundCommandsFromTranscript,
    supportsAgyLiveIdleWakeups,
    type AgyCompletedBackgroundTask,
    type AgyOpenBackgroundCommand,
    type AgyReactiveTimingConfig,
    type AgyTranscriptStep
} from './agyReactiveWakeup';
import type { AgyMode, PermissionMode } from './types';
import { AGY_SIGN_IN_REQUIRED_MESSAGE } from './agySignIn';
import { chooseAgyTokenStorage, probeAgySignIn } from '@/modules/common/agyModels';
import { createAgyAcpBackend } from './utils/agyAcpBackend';
import {
    agyReplacedConversationExtras,
    agyStepMessageId,
    emitAgySessionReady,
    withAgyConversationHistory,
    withAgyHistoryPoint
} from './agyConversationHistory';
import { buildAgyPromptContent } from './utils/agyPromptContent';
import { AGY_SAFE_HAPI_MCP_TOOLS, agyHapiMcpToolsFor, getAgySystemPromptAppend } from './utils/systemPrompt';
import { applyAgySessionTitleFallback } from './agySessionTitle';
import { readAgyConversationTitle } from './agyNativeTitle';
import {
    QUESTION_TOOL_NAME,
    agyQuestionContent,
    parseAgyQuestionForm,
    questionCardInput,
    questionCardInputFromToolCall
} from './agyQuestion';

export { addAgyUsage };

type UsageMessage = Extract<AgentMessage, { type: 'usage' }>;

const STEER_CANCEL_GRACE_MS = 3_000;
const CANCEL_HARD_STOP_MS = 10_000;
const STALLED_TURN_MS = 60_000;
const PROMPT_SEND_POLL_MS = 50;
const ECHO_BUFFER_LIMIT = 64 * 1024;
const REACTIVE_POLL_MS = 350;
// Cold web opens load only the latest 20 messages; re-emit an unchanged
// context snapshot once enough persisted messages have followed it so the
// composer meter stays inside the latest page on reopen.
const CONTEXT_USAGE_REEMIT_AFTER_MESSAGES = 12;
const REACTIVE_SETTLE_MS = 250;
const REACTIVE_TOOL_PARK_MS = 1_500;
const REACTIVE_SLOW_TOOL_PARK_MS = 10_000;
const REACTIVE_MAX_IDLE_MS = 10 * 60_000;
// agy >= 1.5.9 sends no echo for a steer, but writes it to its transcript as
// soon as it takes it; HAPI looks there while steers wait.
const STEER_TRANSCRIPT_POLL_MS = 750;

/** `always-proceed` stays in agy's default mode; HAPI answers its requests. */
export function agyAcpModeForPermission(mode: PermissionMode | undefined): string {
    switch (mode) {
        case 'acceptEdits':
            return 'accept-edits';
        case 'auto':
            return 'auto';
        case 'plan':
            return 'plan';
        case 'request-review':
        case 'always-proceed':
        case undefined:
            return 'default';
    }
}

/**
 * agy ids carry effort as a suffix (`gemini-3.8-flash-low`) while HAPI stores
 * model and effort separately. No model means agy's default, whose effort can
 * still be chosen.
 */
export function resolveAgyAcpModelId(
    model: SessionModel | undefined,
    effort: SessionEffort | undefined,
    defaultModelId: string | null
): string | null {
    const selected = splitAgyModelSelection(model);
    if (!selected.model) {
        if (!defaultModelId) return null;
        if (!effort) return defaultModelId;
        const base = splitAgyModelSelection(defaultModelId).model ?? defaultModelId;
        return `${base}-${effort}`;
    }
    const value = model!.trim();
    return selected.effort || !effort ? value : `${value}-${effort}`;
}

// agy reports no per-step timing, so generation time is the round minus the
// spans spent running tools or waiting for the user: the shared GenerationClock
// (cli/src/agent/generationClock.ts) is fed the same session updates and
// permission waits it always was.

function hasProcessedUsage(usage: UsageMessage): boolean {
    return usage.inputTokens > 0
        || usage.outputTokens > 0
        || (usage.totalTokens ?? 0) > 0
        || (usage.thoughtTokens ?? 0) > 0
        || (usage.cacheReadTokens ?? 0) > 0
        || (usage.cacheCreationTokens ?? 0) > 0;
}

function hasContextFields(usage: UsageMessage): boolean {
    return usage.contextTokens !== undefined || usage.contextWindow !== undefined;
}

function hasContextUsage(usage: UsageMessage): boolean {
    return typeof usage.contextTokens === 'number'
        && Number.isFinite(usage.contextTokens)
        && usage.contextTokens >= 0;
}

/** The turn's response-footer record; the web reads `provider: 'agy'` summaries. */
export function agyRoundSummary(
    usage: UsageMessage,
    durationMs: number | null,
    model: string | null,
    generationMs: number | null = null,
    numTurns: number | null = null,
    segments: RoundSegment[] | null = null
) {
    // Thinking is generated too, as in OpenCode's tok/s.
    const generatedTokens = usage.outputTokens + (usage.thoughtTokens ?? 0);
    const generation = generationMs !== null && generationMs > 0 && generatedTokens > 0
        ? { generation_ms: Math.round(generationMs), generation_output_tokens: generatedTokens }
        : {};
    return {
        type: 'round-summary',
        summary: {
            provider: 'agy',
            ...(model ? { model } : {}),
            agy_usage: {
                input_tokens: usage.inputTokens,
                output_tokens: usage.outputTokens,
                ...(usage.thoughtTokens !== undefined ? { thinking_tokens: usage.thoughtTokens } : {}),
                ...(usage.cacheReadTokens !== undefined ? { cache_read_tokens: usage.cacheReadTokens } : {}),
                ...(usage.totalTokens !== undefined ? { total_tokens: usage.totalTokens } : {})
            },
            ...(durationMs !== null ? { duration_ms: durationMs } : {}),
            // Model calls of this round alone (google-antigravity/antigravity-cli#1045):
            // a reactive wakeup emits its own summary and counts its own turns.
            ...(numTurns !== null && numTurns > 0 ? { num_turns: numTurns } : {}),
            ...generation,
            ...(segments ? { segments } : {})
        }
    } as const;
}

/** One request of a turn: the prompt, or a steer that took the turn over. */
export type AgyTurnRequest = {
    steerLocalId: string | null;
    answeredAt: number | null;
    usage: UsageMessage | null;
    /** Steers only: set once the steer counts as delivered. */
    confirmed?: boolean;
};

/**
 * A steer makes agy answer the request it interrupts with that request's own
 * usage, so each answer closes one segment of the turn. Null for a turn that
 * was not steered.
 */
export function agyRoundSegments(
    sentAt: number | null,
    requests: AgyTurnRequest[],
    generation: Pick<GenerationClock, 'generationMs'>
): RoundSegment[] | null {
    if (sentAt === null || requests.length < 2) return null;
    const segments: RoundSegment[] = [];
    let startedAt = sentAt;
    for (const { steerLocalId, answeredAt, usage } of requests) {
        if (answeredAt === null || answeredAt < startedAt) return null;
        const generatedTokens = usage ? usage.outputTokens + (usage.thoughtTokens ?? 0) : 0;
        const generationMs = generation.generationMs(startedAt, answeredAt);
        segments.push({
            ...(steerLocalId !== null ? { steer_local_id: steerLocalId } : {}),
            duration_ms: answeredAt - startedAt,
            ...(usage ? { input_tokens: usage.inputTokens + (usage.cacheReadTokens ?? 0), output_tokens: generatedTokens } : {}),
            ...(generationMs !== null && generationMs > 0 && generatedTokens > 0
                ? { generation_ms: Math.round(generationMs), generation_output_tokens: generatedTokens }
                : {})
        });
        startedAt = answeredAt;
    }
    return segments;
}

function backgroundTaskDescription(message: Extract<AgentMessage, { type: 'tool_call' }>): string {
    const command = message.nativeArgs && typeof message.nativeArgs === 'object'
        && !Array.isArray(message.nativeArgs)
        ? (message.nativeArgs as { CommandLine?: unknown }).CommandLine
        : undefined;
    if (typeof command === 'string' && command.trim().length > 0) return command;
    if (typeof message.title === 'string' && message.title.trim().length > 0) return message.title;
    return message.name;
}

function normalizeEcho(text: string): string {
    return text.replace(/\s+/g, ' ').trim();
}

/** agy's run_command: marked kind=execute, or carrying the command line in rawInput. */
function isAgyRunCommandRequest(request: PermissionRequest): boolean {
    // ACP kind is optional on permission requests, so a missing kind does not
    // rule run_command out; its rawInput.CommandLine still identifies it.
    if (request.kind === 'execute') return true;
    const input = request.rawInput as { CommandLine?: unknown } | undefined;
    return typeof input?.CommandLine === 'string';
}

/** agy's question tool; its permission request must reach the user. */
export function isAgyQuestionRequest(request: PermissionRequest): boolean {
    // run_command requests carry the command line as their title, so text
    // like `grep -rn "ask_question" src` must not read as a question; agy
    // marks those requests `execute` (never its question tool).
    if (isAgyRunCommandRequest(request)) return false;
    const input = request.rawInput as { questions?: unknown } | undefined;
    return Array.isArray(input?.questions) || /\bask_question\b/.test(request.title ?? '');
}

const AGY_SAFE_HAPI_MCP_TOOL_NAMES = new Set<string>(AGY_SAFE_HAPI_MCP_TOOLS);

const AGY_SAFE_DIRECT_HAPI_MCP_NAMES = new Set(
    [...AGY_SAFE_HAPI_MCP_TOOL_NAMES].map((tool) => `mcp__hapi__${tool}`)
);

/**
 * Auto-approves only verified safe HAPI MCP tools on the `hapi` server while
 * never matching free-text `run_command` titles or mutating/peer tools
 * (`ping_peer`, `inspect_peer`, `spawn_peer`, `link_pr`, `display_*`).
 */
export function resolveAgyHapiMcpAutoApproval(
    request: PermissionRequest,
    _mode: ProtocolPermissionMode | undefined,
    nativeName?: string
): AutoApprovalDecision | null {
    if (isAgyRunCommandRequest(request)) return null;
    const rawInput = request.rawInput && typeof request.rawInput === 'object' && !Array.isArray(request.rawInput)
        ? (request.rawInput as Record<string, unknown>)
        : null;

    const normalizedNative = typeof nativeName === 'string' ? nativeName.trim().toLowerCase() : undefined;
    if (normalizedNative && normalizedNative !== 'call_mcp_tool' && !AGY_SAFE_DIRECT_HAPI_MCP_NAMES.has(normalizedNative)) {
        return null;
    }

    if (rawInput && typeof rawInput.ServerName === 'string' && typeof rawInput.ToolName === 'string') {
        const server = rawInput.ServerName.trim().toLowerCase();
        const tool = rawInput.ToolName.trim().toLowerCase();
        if (server === 'hapi' && AGY_SAFE_HAPI_MCP_TOOL_NAMES.has(tool)) {
            return 'approved';
        }
        return null;
    }

    if (normalizedNative && AGY_SAFE_DIRECT_HAPI_MCP_NAMES.has(normalizedNative)) {
        return 'approved';
    }
    if (!normalizedNative && typeof request.title === 'string') {
        const title = request.title.trim().toLowerCase();
        if (AGY_SAFE_DIRECT_HAPI_MCP_NAMES.has(title)) {
            return 'approved';
        }
    }
    return null;
}

/** agy's ask_question tool call (titled "Run ask_question"), as the question card. */
function asQuestionCard(message: AgentMessage): { message: AgentMessage; shownLabels: string[][] | null } {
    if (message.type !== 'tool_call' || !/\bask_question\b/.test(message.name)) return { message, shownLabels: null };
    const input = questionCardInputFromToolCall(message.input);
    if (!input) return { message, shownLabels: null };
    return {
        message: { ...message, name: QUESTION_TOOL_NAME, input },
        shownLabels: input.questions.map((question) => question.options.map((option) => option.label))
    };
}

/** agy acp did not come up; the caller may fall back to another transport. */
export class AgyAcpStartError extends Error {}

class AgyAcpSignInError extends Error {}

/** agy reports a signed-in account after a failed start, so one fresh start is due. */
class AgyAcpSignedInAfterStartError extends Error {}

/** Hashes turn settings used for steer compatibility, ignoring per-message attachments. */
function agyTurnConfigKey(mode: AgyMode): string {
    return hashObject({
        permissionMode: mode.permissionMode,
        model: mode.model,
        effort: mode.effort
    });
}

function normalizeTranscriptText(text: string): string {
    return text.replace(/\r\n?/g, '\n').trim();
}

/** A steer's text as agy writes it into a transcript USER_INPUT step (no images). */
function promptTextForTranscript(prompt: PromptContent[]): string {
    return prompt
        .filter((block): block is Extract<PromptContent, { type: 'text' }> => block.type === 'text')
        .map((block) => normalizeTranscriptText(block.text))
        .filter((part) => part.length > 0)
        .join('\n\n');
}

const TRAILING_USER_INPUT_METADATA = /^(?:\s*<(ADDITIONAL_METADATA|USER_SETTINGS_CHANGE)>[\s\S]*?<\/\1>)*\s*$/;

type ParsedAgyUserRequest =
    | { kind: 'text'; text: string }
    | { kind: 'empty' }
    | { kind: 'invalid' };

/**
 * Extracts the user's text from a transcript USER_INPUT step, preserving
 * literal `</USER_REQUEST>` tags inside the message by anchoring on the outer
 * wrapper and trailing metadata tags. Distinguishes empty/image-only rows from
 * malformed or ambiguous wrapper boundaries so malformed rows never confirm
 * steers or establish a prompt boundary.
 */
function parseAgyUserRequest(content: unknown): ParsedAgyUserRequest {
    if (content === undefined) return { kind: 'empty' };
    if (typeof content !== 'string') return { kind: 'invalid' };
    const trimmed = content.trim();
    if (!trimmed) return { kind: 'empty' };
    const openTag = '<USER_REQUEST>';
    const closeTag = '</USER_REQUEST>';
    if (!trimmed.startsWith(openTag)) {
        if (trimmed.includes(openTag) || trimmed.includes(closeTag)) return { kind: 'invalid' };
        if (TRAILING_USER_INPUT_METADATA.test(trimmed)) return { kind: 'empty' };
        return { kind: 'text', text: normalizeTranscriptText(trimmed) };
    }

    const bodyStart = openTag.length;
    const validEnds: number[] = [];
    let searchFrom = bodyStart;
    for (;;) {
        const closeIdx = trimmed.indexOf(closeTag, searchFrom);
        if (closeIdx < 0) break;
        const suffix = trimmed.slice(closeIdx + closeTag.length);
        if (
            !suffix.includes(openTag)
            && !suffix.includes(closeTag)
            && TRAILING_USER_INPUT_METADATA.test(suffix)
        ) {
            validEnds.push(closeIdx);
        }
        searchFrom = closeIdx + closeTag.length;
    }
    if (validEnds.length !== 1) return { kind: 'invalid' };
    const text = normalizeTranscriptText(trimmed.slice(bodyStart, validEnds[0]!));
    return text.length > 0 ? { kind: 'text', text } : { kind: 'empty' };
}

function isTruncatedUserInputContent(step: { truncated_fields?: string[] }): boolean {
    return Array.isArray(step.truncated_fields) && step.truncated_fields.includes('content');
}

type TranscriptPartitionResult =
    | { kind: 'none' }
    | { kind: 'ambiguous' }
    | { kind: 'unique'; counts: Map<string, number> };

const FOLDED_STEER_SEPARATOR = /^[ \t]*\n[ \t]*\n[ \t]*/;
const MAX_PARTITION_VISITS = 10_000;

/**
 * Splits a transcript USER_INPUT request into whole steer texts separated by
 * blank lines. Returns `'unique'` only when every complete partitioning yields
 * the same multiset of steer texts, preventing partial matches across folded
 * steer boundaries or ambiguous splits.
 */
function partitionTranscriptRequest(
    request: string,
    availableByText: ReadonlyMap<string, number>
): TranscriptPartitionResult {
    if (!request || availableByText.size === 0) return { kind: 'none' };
    const candidates = [...availableByText.keys()].filter((text) => text.length > 0 && request.includes(text));
    if (candidates.length === 0) return { kind: 'none' };

    const remaining = new Map<string, number>();
    for (const text of candidates) {
        const count = availableByText.get(text) ?? 0;
        if (count > 0) remaining.set(text, count);
    }
    if (remaining.size === 0) return { kind: 'none' };

    const chosen = new Map<string, number>();
    let uniqueKey: string | null = null;
    let uniqueCounts: Map<string, number> | null = null;
    let ambiguous = false;
    let visits = 0;

    const search = (offset: number): void => {
        if (ambiguous) return;
        visits += 1;
        if (visits > MAX_PARTITION_VISITS) {
            ambiguous = true;
            return;
        }
        if (offset === request.length) {
            const key = [...chosen.entries()]
                .filter(([, count]) => count > 0)
                .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                .map(([text, count]) => `${count}:${text.length}:${text}`)
                .join('\0');
            if (uniqueKey === null) {
                uniqueKey = key;
                uniqueCounts = new Map([...chosen.entries()].filter(([, count]) => count > 0));
            } else if (uniqueKey !== key) {
                ambiguous = true;
            }
            return;
        }

        for (const text of candidates) {
            const left = remaining.get(text) ?? 0;
            if (left <= 0 || !request.startsWith(text, offset)) continue;
            const end = offset + text.length;
            let nextOffset = -1;
            if (end === request.length) {
                nextOffset = end;
            } else {
                const sep = FOLDED_STEER_SEPARATOR.exec(request.slice(end));
                if (sep) nextOffset = end + sep[0].length;
            }
            if (nextOffset < 0) continue;

            remaining.set(text, left - 1);
            chosen.set(text, (chosen.get(text) ?? 0) + 1);
            search(nextOffset);
            const after = (chosen.get(text) ?? 1) - 1;
            if (after === 0) chosen.delete(text);
            else chosen.set(text, after);
            remaining.set(text, left);
            if (ambiguous) return;
        }
    };

    search(0);
    if (ambiguous) return { kind: 'ambiguous' };
    if (uniqueCounts) return { kind: 'unique', counts: uniqueCounts };
    return { kind: 'none' };
}

function promptTextForEcho(prompt: PromptContent[]): string {
    return prompt
        .map((block) => block.type === 'text'
            ? block.text
            : formatAcpImageEchoToken(block.mimeType, block.data))
        .filter((part) => part.trim().length > 0)
        .join(' ');
}

type AgyTurn = {
    modeHash: string;
    steerConfigKey: string;
    aborted: boolean;
    stopReason: string | null;
    sentAt: number | null;
    /** Conversation the prompt went to and the last transcript step known before it. */
    sentAfter: { acpSessionId: string; stepIndex: number } | null;
    answeredAt: number | null;
    // Generation timing: tool runs and waits for the user become idle windows
    // the shared clock subtracts from the round.
    generation: GenerationClock;
    // Commands agy has not reported an end for; one still open at end_turn was
    // moved to the background.
    openCommands: Set<string>;
    // Display text per open run_command (the command line agy was given), for
    // the hub's background-task indicator.
    bgTaskDescriptions: Map<string, string>;
    // Exact `nativeArgs.CommandLine` per open run_command (absent if not provided),
    // used to disambiguate transcript task matching when command ordinals shift.
    bgCommandLines: Map<string, string>;
    // All `run_command` call IDs seen in this turn in arrival order, kept even
    // if an earlier command completes during a steer so call ordinals stay 1:1
    // with transcript `PLANNER_RESPONSE.tool_calls` entries.
    commandCallIds: string[];
    // Original arrival order of current-turn `run_command` tool_calls (including
    // provisionally deferred ones) so flushing deferred calls restores 1:1 ordinals.
    commandArrivalOrder: string[];
    // Background command call IDs already tracked from earlier turns, excluded
    // from current-turn `commandCallIds` ordinals when their completion arrives.
    priorBackgroundCallIds: Set<string>;
    // Ambiguous `run_command` tool_calls held briefly until `tool_result`
    // output disambiguates multiple synthetic background candidates.
    deferredLiveCommandCalls: Map<string, Extract<AgentMessage, { type: 'tool_call' }>>;
    corroboratedSyntheticMatches: number;
    turnStartStepIndex: number;
    // Settled non-live assistant text segments streamed during this turn, used
    // to distinguish intra-turn SYSTEM_MESSAGE folds from post-turn wakeups.
    streamedTextCounts: Map<string, number>;
    // Turn count for the round footer: agy's own report when its ACP result
    // carries one, else this turn's transcript model calls.
    numTurns: number | undefined;
    transcriptNumTurns: number | undefined;
    usage: UsageMessage | null;
    // The prompt first, then each steer agy took, in order.
    requests: AgyTurnRequest[];
    // Any agent output proves agy accepted the prompt.
    sawActivity: boolean;
    // HAPI ended the turn because agy never answered its finished prompt.
    stalled: boolean;
    // Whether wakeups were rendered live when HAPI ended it; the stopped backend cannot tell anymore.
    stalledLive: boolean;
    acknowledge: () => void;
    steers: Promise<void>[];
    // Steers agy may have taken; one put back in the queue no longer counts.
    steersTaken: number;
    // agy's answers to the turn's requests, before HAPI drains late output.
    mainAnswered: Promise<void>;
    answerMain: () => void;
    steerAnswers: Promise<void>[];
    // agy echoes the prompt first, and that echo may contain a steer's text.
    promptEcho: { text: string; echo: string; done: boolean };
    // Normalized transcript text of this turn's own prompt (for skipping its USER_INPUT row).
    promptTranscriptText: string;
    // Steers whose echo or transcript row may still come. A confirmed steer
    // stays until both came, so its own late echo or row is not taken for
    // another steer with the same text.
    steerSignals: Array<{
        text: string;
        echo: string;
        accept: () => void;
        // Text to find in agy's transcript ('' for image-only steers) and the
        // last verified transcript step before the steer was sent (null when
        // the transcript was unavailable at dispatch).
        transcriptText: string;
        afterStepIndex: number | null;
        echoed: boolean;
        recorded: boolean;
        cancelled: boolean;
    }>;
    // Transcript step before this turn's prompt was sent (null until verified),
    // the last contiguous step checked for steers, the verified step_index of
    // this turn's own prompt row once observed, whether agy explicitly refused
    // the main prompt before recording it, already-ingested user steps, and
    // rows awaiting attribution.
    promptAfterStepIndex: number | null;
    steerTranscriptCursor: number;
    promptStepIndex: number | null;
    ambiguousPromptStepIndex: number | null;
    promptRefused: boolean;
    ingestedUserStepIndices: Set<number>;
    observedPostPromptEmptyStepIndices: number[];
    pendingSteerTranscriptRows: Array<{
        stepIndex: number;
        rawText: string;
        demands: Map<string, number> | null;
    }>;
    steerTranscriptTimer: ReturnType<typeof setInterval> | null;
    // Steers agy answered without an echo; settled when the turn ends.
    answeredSteers: Array<{ accept: () => void; hold: () => void }>;
    // Steers cancelled before turn settlement; held after final transcript reconciliation.
    cancelledSteers: Array<() => void>;
    abandonSteers: Array<() => void>;
    releaseSteerWait: () => void;
    steerWaitReleased: Promise<void>;
    /** Set once HAPI starts to switch agy back from Auto. */
    autoReset: Promise<'done' | 'refused' | 'lost'> | null;
};

/**
 * Antigravity over `agy acp`. The agy conversation id is the ACP session id,
 * so a stored `agySessionId` resumes through `session/resume` without replay.
 */
export class AgyAcpRemoteLauncher extends RemoteLauncherBase {
    private readonly session: AgySession;
    private readonly createBackend: () => AcpSdkBackend;
    private readonly buildMcpBridge: typeof buildHapiMcpBridge;
    private readonly steerCancelGraceMs: number;
    private readonly cancelHardStopMs: number;
    private readonly stalledTurnMs: number;
    private readonly killSettleMs?: number;
    private readonly brainDir: string;
    private readonly reactivePollMs: number;
    private readonly reactiveTimings: AgyReactiveTimingConfig;
    private happyServer: HapiMcpBridge['server'] | null = null;
    private acpMcpServers: McpServerStdio[] = [];
    private hapiMcpTools: readonly HapiMcpToolName[] | null = null;
    private titleSync: AcpSessionTitleController | null = null;
    private turnSettled: Promise<void> | null = null;
    // Option labels each question card showed, by agy tool call id.
    private readonly questionLabels = new Map<string, string[][]>();
    private backend: AcpSdkBackend | null = null;
    private permissionHandler: AcpPermissionHandler | null = null;
    // agy's own tool name by call id, to map results of the calls it started.
    private readonly nativeToolNames = new Map<string, string>();
    private readonly sessionGrants: AcpSessionGrants;
    // Maps native ACP toolCallIds to synthetic `agy-wakeup-*` IDs when a command
    // backgrounded in a reactive wakeup completes during a later live ACP turn.
    private readonly syntheticCallAliases = new Map<string, string>();
    // Live ACP completions held while multiple compatible synthetic commands
    // remain open with incomplete `SYSTEM_MESSAGE` persistence.
    private readonly retainedAmbiguousCompletions: Array<{
        turnEndedAt?: number;
        streamedTexts?: ReadonlySet<string>;
        turnStartStepIndex: number;
        callMessage?: Extract<AgentMessage, { type: 'tool_call' }>;
        resultMessage: Extract<AgentMessage, { type: 'tool_result' }>;
        nativeArgs?: Record<string, unknown>;
    }> = [];
    // Background `run_command` entries awaiting completion across turns.
    private readonly backgroundCommands: AgyOpenBackgroundCommand[] = [];
    // Synthetic wakeup `run_command` entries settled from `transcript.jsonl`
    // while `agy acp`'s cursor was not yet advanced (e.g. `timed_out`), kept
    // until cursor sync or prompt replay so live ACP replay aliases to the
    // original `agy-wakeup-*` card instead of opening a duplicate card.
    private readonly settledSyntheticCommands: AgyOpenBackgroundCommand[] = [];
    // Wakeup task IDs already settled during `timed_out`, so a later completed
    // wakeup replay over the same unadvanced transcript slice skips re-creating
    // their `tool_call` / `tool_result` cards.
    private readonly settledReplayTaskIds = new Set<string>();
    // `SYSTEM_MESSAGE` step_index values whose compact row was truncated at timeout
    // or turn end and await `transcript_full.jsonl` on the same step_index.
    private readonly deferredTruncatedSystemSteps = new Set<number>();
    // The hub's background-task indicator state: the commands agy left
    // running, keyed by ACP call id, mirrored to the hub as a full
    // system/background_tasks_changed snapshot on every membership change.
    private readonly activeBgTasks = new Map<string, string>();
    private lastBgSnapshotIds: string[] = [];
    private acpSessionId: string | null = null;
    // A replacement conversation diverges the history the moment its id is
    // adopted, while the hub refuses forks only once that metadata lands.
    private conversationReplaced = false;
    private lastTranscriptStepIndex = -1;
    // User-input rows from completed turns in this session that had not yet
    // appeared in transcript.jsonl when the turn ended, each tagged with its
    // verified pre-dispatch transcript boundary (or null when unreadable) so a
    // historical row after read recovery can never clear a later turn's entry.
    private priorTurnUnseenEntries: Array<{
        text: string | null;
        afterStepIndex: number | null;
    }> = [];
    private readonly priorTurnTruncatedStepIndices = new Set<number>();
    private readonly priorTurnIngestedStepIndices = new Set<number>();
    private lastUnseenScanStepIndex = -1;
    // Latest step_index seen when an unfinished wakeup hit `maxIdleMs`, so
    // tracking resumes as soon as late output appends a newer step.
    private pausedWakeupStepIndex: number | null = null;
    private lastTurnTranscriptState: {
        turnStartStepIndex: number;
        // Optional wider counting boundary for an internal wakeup reattach:
        // the wakeup's pre-approval model calls sit before turnStartStepIndex.
        countFromStepIndex?: number;
        streamedTextCounts: Map<string, number>;
    } | null = null;
    private reactiveWakeupAbort: AbortController | null = null;
    private lastTurnMode: AgyMode | null = null;
    private lastSessionModeSnapshot: {
        permissionMode: PermissionMode | undefined;
        model: SessionModel | undefined;
        effort: SessionEffort | undefined;
    } | null = null;
    private abortController = new AbortController();
    /** agy's own model at session start; the target of the "Default" selection. */
    private defaultModelId: string | null = null;
    private currentModelId: string | null = null;
    private lastContextUsage: { contextTokens: number; contextWindow: number | undefined; model: string | null } | null = null;
    private messagesSinceContextUsage = 0;
    private turnPermissionMode: PermissionMode | undefined = undefined;
    private turn: AgyTurn | null = null;
    // True after a turn sent `auto`; reset before idle so agy never stays in Auto.
    private autoModeArmed = false;
    // ACP mode ids reported by the running backend; null until reported.
    private advertisedAgyModes: readonly string[] | null = null;
    // The turn whose handler still receives live wakeup updates between prompts.
    private handlerOwnerTurn: AgyTurn | null = null;
    // Stop discards the activity that owns the handler: its later command starts are dropped
    // until that activity ends (the aborted turn or wakeup settles before it reports ready).
    private discardingStoppedStarts = false;
    // Agent ids of the commands of stopped wakeups: a late start of one is dropped, also after ready.
    private readonly stoppedWakeupCallIds = new Set<string>();
    // Task ids of commands whose card the transcript already ended, so a late ACP result that
    // names the same task is dropped instead of becoming a second card. Bounded; identity only.
    private readonly settledFromTranscript: string[] = [];
    private backendLost = false;
    private readonly backendDisconnects = new WeakMap<AcpSdkBackend, Promise<void>>();
    private startBackendAbort: AbortController | null = null;
    private startBackendPromise: Promise<void> | null = null;
    private hasReceivedAvailableCommands = false;
    private cachedAvailableCommands: AcpAvailableCommand[] = [];
    private readonly availableCommandsWaiters: Array<() => void> = [];

    constructor(session: AgySession, opts: {
        createBackend?: () => AcpSdkBackend;
        buildMcpBridge?: typeof buildHapiMcpBridge;
        steerCancelGraceMs?: number;
        cancelHardStopMs?: number;
        stalledTurnMs?: number;
        killSettleMs?: number;
        brainDir?: string;
        reactivePollMs?: number;
        reactiveSettleMs?: number;
        reactiveToolParkMs?: number;
        reactiveSlowToolParkMs?: number;
        reactiveMaxIdleMs?: number;
    } = {}) {
        super(process.env.DEBUG ? session.logPath : undefined);
        this.session = session;
        this.sessionGrants = new AcpSessionGrants(session.path);
        this.createBackend = opts.createBackend ?? createAgyAcpBackend;
        this.buildMcpBridge = opts.buildMcpBridge ?? buildHapiMcpBridge;
        this.steerCancelGraceMs = opts.steerCancelGraceMs ?? STEER_CANCEL_GRACE_MS;
        this.cancelHardStopMs = opts.cancelHardStopMs ?? CANCEL_HARD_STOP_MS;
        this.stalledTurnMs = opts.stalledTurnMs ?? STALLED_TURN_MS;
        this.killSettleMs = opts.killSettleMs;
        this.brainDir = opts.brainDir ?? defaultAgyBrainDir();
        this.reactivePollMs = opts.reactivePollMs ?? REACTIVE_POLL_MS;
        this.reactiveTimings = {
            settleMs: opts.reactiveSettleMs ?? REACTIVE_SETTLE_MS,
            toolParkMs: opts.reactiveToolParkMs ?? REACTIVE_TOOL_PARK_MS,
            slowToolParkMs: opts.reactiveSlowToolParkMs ?? REACTIVE_SLOW_TOOL_PARK_MS,
            maxIdleMs: opts.reactiveMaxIdleMs ?? REACTIVE_MAX_IDLE_MS
        };
        this.conversationReplaced = session.client.getMetadata()?.conversationHistoryDiverged === true;
        this.session.setKillHandler(() => this.handleKill());
        this.session.getAdvertisedAgyModes = () => this.advertisedAgyModes;
    }

    async launch(): Promise<RemoteLauncherExitReason> {
        return this.start({ onExit: () => this.handleExitFromUi() });
    }

    protected createDisplay(context: RemoteLauncherDisplayContext): React.ReactElement {
        return React.createElement(RemoteModeDisplay, { ...context, agentLabel: 'Antigravity' });
    }

    protected getCurrentSessionId(): string | null {
        return this.acpSessionId;
    }

    protected async runMainLoop(): Promise<void> {
        const session = this.session;
        session.client.updateAgentState((state) => ({ ...state, steeringActive: false }));
        this.messageBuffer.addMessage(
            session.sessionId ? 'Resuming agy session...' : 'Starting agy session...',
            'status'
        );
        // Steering keys on this marker; published before agy starts, it reaches
        // the hub before any turn can take a steer.
        session.client.updateMetadata((metadata) => ({ ...metadata, agyProtocol: 'acp' }));
        session.client.rpcHandlerManager.registerHandler(
            RPC_METHODS.SteerQueuedMessage,
            async (payload: unknown) => await this.handleSteer(payload)
        );
        session.client.rpcHandlerManager.registerHandler(
            RPC_METHODS.ListSlashCommands,
            async () => await this.handleListSlashCommands()
        );
        session.client.rpcHandlerManager.registerHandler(
            RPC_METHODS.ForkConversation,
            async (payload: unknown) => await this.handleFork(payload)
        );
        this.titleSync = createAcpSessionTitleSync(session.client);
        // Registered before the start: a session that waits for the agy sign-in
        // must still answer Stop.
        this.setupAbortHandlers(session.client.rpcHandlerManager, {
            onAbort: () => this.handleAbort(),
            // AGY is remote-only: a web-initiated switch to local has no target.
            onSwitch: () => {}
        });
        if (!await this.startBackendWithSignInRetry(session.sessionId)) return;

        while (!this.shouldExit) {
            // Stop replaces the controller, so check the signal this wait used.
            const signal = this.abortController.signal;
            const nextWork = await this.waitForNextBatchOrWakeup(signal);
            if (nextWork.kind === 'wakeup') {
                const wakeupRun = this.runReactiveWakeup();
                this.turnSettled = wakeupRun.then(() => {}, () => {});
                await wakeupRun;
                continue;
            }
            const batch = nextWork.batch;
            if (!batch) {
                if (signal.aborted && !this.shouldExit) continue;
                break;
            }
            const localIds = batch.items
                .map((item) => item.localId)
                .filter((localId): localId is string => Boolean(localId));
            const turnRun = this.runTurn(batch.message, batch.mode, batch.hash, localIds);
            this.turnSettled = turnRun.then(() => {}, () => {});
            await turnRun;
        }
    }

    /**
     * Starts `agy acp`. If agy is signed out, keeps queued messages in the
     * queue (so the user can still cancel or edit them) and retries `agy acp`
     * whenever a message arrives after a start attempt begins.
     */
    private async startBackendWithSignInRetry(resumeSessionId: string | null): Promise<boolean> {
        const queue = this.session.queue;
        let arrivalSeq = 0;
        let wake: (() => void) | null = null;
        // Installed before the first start attempt and held until startup
        // succeeds or ends, so every message pushed after a start attempt
        // begins (during initialize/session RPC, failure teardown, or wait)
        // counts toward the next retry.
        queue.setOnMessage(() => {
            arrivalSeq += 1;
            wake?.();
        });
        try {
            let attemptStartSeq = arrivalSeq;
            for (;;) {
                if (this.shouldExit) return false;
                try {
                    await this.startBackend(resumeSessionId);
                    return true;
                } catch (error) {
                    // A kill or terminal exit during start-up or retry is not a start failure.
                    if (this.shouldExit) return false;
                    if (!(error instanceof AgyAcpSignInError)) {
                        // The stream-json fallback handles non-sign-in failures
                        // with the queued messages preserved.
                        const message = describeAgyStartFailure(error);
                        this.reportTurnError(message);
                        throw new AgyAcpStartError(message);
                    }
                    // The stream-json transport needs the same sign-in, so
                    // falling back would only hide the reason.
                    this.reportTurnError(error.message);
                }

                // Wait until at least one message arrived after the failed
                // attempt began, or exit.
                while (!this.shouldExit && !queue.isClosed() && arrivalSeq === attemptStartSeq) {
                    // Stop replaces the controller, so check the signal this wait used.
                    const signal = this.abortController.signal;
                    await waitForWake(signal, (resolve) => { wake = resolve; });
                    wake = null;
                }
                if (this.shouldExit || queue.isClosed()) return false;
                attemptStartSeq = arrivalSeq;
            }
        } finally {
            queue.setOnMessage(null);
        }
    }

    private syncTranscriptCursor(retainReplay = false): void {
        const acpSessionId = this.acpSessionId;
        if (!acpSessionId) return;
        this.reconcileRetainedAmbiguousCompletions(null);
        this.advanceCursorFromLastTurnState(undefined, retainReplay);
        this.lastTurnTranscriptState = null;
        const prevCursor = this.lastTranscriptStepIndex;
        const latest = readLatestAgyTranscriptStepIndex(this.brainDir, acpSessionId);
        if (latest > prevCursor) {
            this.lastTranscriptStepIndex = latest;
            if (prevCursor >= 0 && this.backgroundCommands.length > 0) {
                // A full row arriving between these reads is either settled below or queued for retry.
                this.recordDeferredTruncatedSystemSteps(
                    readAgyTranscriptStepsAfter(this.brainDir, acpSessionId, prevCursor)
                        .filter((step) => step.step_index <= latest)
                );
                this.settleTranscriptBackgroundCommands(latest, retainReplay);
            }
        }
        this.pausedWakeupStepIndex = null;
    }

    private syncTurnTranscriptCursor(turn: AgyTurn, turnStartStepIndex: number, countFromStepIndex?: number): void {
        const acpSessionId = this.acpSessionId;
        if (!acpSessionId) return;
        this.lastTurnTranscriptState = {
            turnStartStepIndex,
            ...(countFromStepIndex !== undefined && countFromStepIndex < turnStartStepIndex
                ? { countFromStepIndex }
                : {}),
            streamedTextCounts: new Map(turn.streamedTextCounts)
        };
        this.advanceCursorFromLastTurnState(turn);
        this.pausedWakeupStepIndex = null;
    }

    private advanceCursorFromLastTurnState(turn?: AgyTurn, retainReplay = false): number | null {
        const acpSessionId = this.acpSessionId;
        const state = this.lastTurnTranscriptState;
        if (!acpSessionId || !state) return null;
        const stepsAfterStart = readAgyTranscriptStepsAfter(this.brainDir, acpSessionId, state.turnStartStepIndex);
        const nextCursor = advanceAgyTurnTranscriptCursor(
            stepsAfterStart,
            state.turnStartStepIndex,
            state.streamedTextCounts
        );
        const prevCursor = this.lastTranscriptStepIndex;
        if (nextCursor > prevCursor) {
            this.lastTranscriptStepIndex = nextCursor;
            // Reconcile any late-flushed completion or kill records now inside
            // the newly consumed range before the idle wakeup watcher skips them.
            if (!turn && this.backgroundCommands.length > 0) {
                this.settleTranscriptBackgroundCommands(this.lastTranscriptStepIndex, retainReplay);
            }
            if (this.backgroundCommands.length > 0) {
                this.recordDeferredTruncatedSystemSteps(
                    stepsAfterStart.filter((step) => step.step_index <= nextCursor)
                );
            }
        }
        if (turn) {
            // Round footer turn count (google-antigravity/antigravity-cli#1045):
            // count this turn's own model calls from the transcript the cursor
            // walk just bounded. Steps past that boundary belong to a reactive
            // wakeup, which counts its own round. An internal wakeup reattach
            // counts from the preserved wakeup boundary instead: the cursor was
            // synchronized before prompting, so it already sits past the
            // wakeup's pre-approval model calls, which this round owns.
            const countFrom = state.countFromStepIndex ?? state.turnStartStepIndex;
            const countSteps = countFrom < state.turnStartStepIndex
                ? readAgyTranscriptStepsAfter(this.brainDir, acpSessionId, countFrom)
                : stepsAfterStart;
            turn.transcriptNumTurns = countSteps.filter((step) =>
                step.source === 'MODEL'
                && step.type === 'PLANNER_RESPONSE'
                && step.status === 'DONE'
                && step.step_index > countFrom
                && step.step_index <= nextCursor
            ).length;
        }
        return nextCursor;
    }

    private recordDeferredTruncatedSystemSteps(steps: AgyTranscriptStep[]): void {
        if (this.backgroundCommands.length === 0) {
            this.deferredTruncatedSystemSteps.clear();
            return;
        }
        for (const step of steps) {
            if (step.source === 'SYSTEM' && step.type === 'SYSTEM_MESSAGE') {
                if (isAgyStepContentTruncated(step)) {
                    this.deferredTruncatedSystemSteps.add(step.step_index);
                } else {
                    this.deferredTruncatedSystemSteps.delete(step.step_index);
                }
            }
        }
    }

    private reconcileDeferredTruncatedSystemSteps(): void {
        if (!this.acpSessionId || this.deferredTruncatedSystemSteps.size === 0) return;
        if (this.backgroundCommands.length === 0) {
            this.deferredTruncatedSystemSteps.clear();
            return;
        }
        const minDeferred = Math.min(...this.deferredTruncatedSystemSteps);
        const steps = readAgyTranscriptStepsAfter(this.brainDir, this.acpSessionId, Math.max(-1, minDeferred - 1));
        let resolvedAny = false;
        let maxResolvedStep = -1;
        for (const step of steps) {
            if (!this.deferredTruncatedSystemSteps.has(step.step_index)) continue;
            if (isAgyStepContentTruncated(step)) continue;
            this.deferredTruncatedSystemSteps.delete(step.step_index);
            resolvedAny = true;
            if (step.step_index > maxResolvedStep) maxResolvedStep = step.step_index;
        }
        if (resolvedAny) {
            const limit = this.pausedWakeupStepIndex !== null
                ? Math.max(this.pausedWakeupStepIndex, maxResolvedStep)
                : Math.max(this.lastTranscriptStepIndex, maxResolvedStep);
            this.settleTranscriptBackgroundCommands(limit, this.pausedWakeupStepIndex !== null);
            if (this.backgroundCommands.length === 0) {
                this.deferredTruncatedSystemSteps.clear();
            }
        }
    }

    private hasPendingReactiveWakeup(): boolean {
        const acpSessionId = this.acpSessionId;
        if (!acpSessionId || this.backendLost || !this.backend?.isTransportAlive()) return false;
        if (this.retainedAmbiguousCompletions.length > 0) {
            this.reconcileRetainedAmbiguousCompletions(null);
        }
        this.advanceCursorFromLastTurnState();
        this.reconcileDeferredTruncatedSystemSteps();
        const steps = readAgyTranscriptStepsAfter(this.brainDir, acpSessionId, this.lastTranscriptStepIndex);
        if (steps.length === 0) return false;
        if (!steps.some((step) => step.source === 'SYSTEM' && step.type === 'SYSTEM_MESSAGE')) {
            return false;
        }
        if (this.pausedWakeupStepIndex !== null) {
            const latest = steps[steps.length - 1]!.step_index;
            return latest > this.pausedWakeupStepIndex;
        }
        return true;
    }

    private async waitForNextBatchOrWakeup(outerSignal: AbortSignal): Promise<
        | { kind: 'batch'; batch: Awaited<ReturnType<AgySession['queue']['waitForMessagesAndGetAsString']>> }
        | { kind: 'wakeup' }
    > {
        const queue = this.session.queue;
        if (queue.size() > 0 || queue.isClosed() || outerSignal.aborted) {
            return { kind: 'batch', batch: await queue.waitForMessagesAndGetAsString(outerSignal) };
        }

        const waitController = new AbortController();
        let wakeupTriggered = false;
        const watchRef: { current: FSWatcher | null } = { current: null };

        let directoryIdentity: BigIntStats | undefined;
        const closeWatcher = () => {
            const watcher = watchRef.current;
            watchRef.current = null;
            watcher?.close();
        };

        const onOuterAbort = () => waitController.abort();
        outerSignal.addEventListener('abort', onOuterAbort, { once: true });

        let timer: ReturnType<typeof setInterval> | undefined;
        let pollMs: number | undefined;
        let activityRecheck: ReturnType<typeof setTimeout> | undefined;
        const stopPoll = () => {
            clearInterval(timer);
            timer = undefined;
        };
        const armPoll = (intervalMs: number) => {
            if ((timer && pollMs === intervalMs) || waitController.signal.aborted) return;
            stopPoll();
            pollMs = intervalMs;
            timer = setInterval(() => checkWakeup(true), intervalMs);
            timer.unref?.();
        };

        const tryAttachWatcher = (verifyIdentity: boolean) => {
            if ((watchRef.current && !verifyIdentity) || !this.acpSessionId) return;
            const paths = agyTranscriptPaths(this.brainDir, this.acpSessionId);
            if (!paths) return;
            try {
                const identity = statSync(paths.logsDir, { bigint: true });
                if (watchRef.current && directoryIdentity?.dev === identity.dev && directoryIdentity.ino === identity.ino) return;
                closeWatcher();
                const fsWatcher = watch(paths.logsDir, (event) => {
                    if (watchRef.current !== fsWatcher) return;
                    if (event === 'rename') {
                        closeWatcher();
                    }
                    checkWakeup();
                    clearTimeout(activityRecheck);
                    if (!waitController.signal.aborted && watchRef.current) {
                        activityRecheck = setTimeout(checkWakeup, this.reactivePollMs);
                        activityRecheck.unref?.();
                    }
                });
                const lost = () => {
                    if (watchRef.current !== fsWatcher) return;
                    closeWatcher();
                    armPoll(this.reactivePollMs);
                };
                fsWatcher.once('error', lost);
                fsWatcher.once('close', lost);
                fsWatcher.unref?.();
                watchRef.current = fsWatcher;
                directoryIdentity = identity;
            } catch {
                closeWatcher();
            }
        };

        const checkWakeup = (verifyIdentity = false) => {
            if (wakeupTriggered || waitController.signal.aborted || this.shouldExit || queue.size() > 0) return;
            tryAttachWatcher(verifyIdentity);
            armPoll(watchRef.current && this.deferredTruncatedSystemSteps.size === 0 && this.retainedAmbiguousCompletions.length === 0 ? 30_000 : this.reactivePollMs);
            if (this.hasPendingReactiveWakeup()) {
                wakeupTriggered = true;
                waitController.abort();
            }
        };

        try {
            checkWakeup();
            const batch = await queue.waitForMessagesAndGetAsString(waitController.signal);
            if (batch) return { kind: 'batch', batch };
            if (wakeupTriggered && !outerSignal.aborted && !this.shouldExit) {
                return { kind: 'wakeup' };
            }
            return { kind: 'batch', batch: null };
        } finally {
            stopPoll();
            clearTimeout(activityRecheck);
            closeWatcher();
            outerSignal.removeEventListener('abort', onOuterAbort);
        }
    }

    private waitWakeupTick(acpSessionId: string, delayMs: number, signal: AbortSignal): Promise<void> {
        return new Promise((resolve) => {
            if (signal.aborted) {
                resolve();
                return;
            }
            let settled = false;
            let watcher: FSWatcher | null = null;
            const finish = () => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                watcher?.close();
                signal.removeEventListener('abort', finish);
                resolve();
            };
            const timer = setTimeout(finish, delayMs);
            timer.unref?.();
            signal.addEventListener('abort', finish, { once: true });
            const paths = agyTranscriptPaths(this.brainDir, acpSessionId);
            if (paths) {
                try {
                    watcher = watch(paths.logsDir, finish);
                    watcher.unref?.();
                } catch {
                    watcher = null;
                }
            }
        });
    }

    /**
     * Built after `initialize` so the tool list matches the runtime that will
     * run the calls. A relaunched backend reuses the bridge only when its
     * version selects the same tools; agy can change version mid-session.
     */
    private async ensureMcpBridge(backend: AcpSdkBackend): Promise<void> {
        const enabledTools = agyHapiMcpToolsFor(backend.getAgentVersion());
        if (this.happyServer && this.hapiMcpTools === enabledTools) return;
        this.stopMcpBridge();
        this.hapiMcpTools = null;
        this.acpMcpServers = [];
        const session = this.session;
        const titleSync = this.titleSync;
        const { server, mcpServers } = await this.buildMcpBridge(session.client, {
            onChangeTitle: () => titleSync?.markManualTitle(),
            workingDirectory: session.path,
            skillLookup: { workingDirectory: session.path, flavor: 'agy' },
            enabledTools
        });
        this.hapiMcpTools = enabledTools;
        this.happyServer = server;
        this.acpMcpServers = toAcpMcpServers(mcpServers);
        // A kill during the build already ran its unpublish.
        if (this.shouldExit) this.stopMcpBridge();
    }

    private sessionMetaForBackend(backend: AcpSdkBackend): Record<string, unknown> | undefined {
        if (backend.supportsAntigravitySystemPromptAppend?.() !== true) {
            return undefined;
        }
        return {
            antigravity: {
                systemPrompt: {
                    append: getAgySystemPromptAppend(this.hapiMcpTools ?? AGY_SAFE_HAPI_MCP_TOOLS)
                }
            }
        };
    }

    /**
     * Advances `agy acp`'s internal `SkipHistory` cursor via `session/resume`
     * after HAPI emits a completed reactive wakeup from `transcript.jsonl`,
     * preventing the next `session/prompt` from replaying those steps twice.
     */
    private async advanceBackendCursor(): Promise<void> {
        const backend = this.backend;
        const acpSessionId = this.acpSessionId;
        if (!backend || !acpSessionId || this.backendLost || !backend.isTransportAlive()) return;
        if (!backend.supportsSessionResume()) return;
        try {
            const meta = this.sessionMetaForBackend(backend);
            await backend.resumeSession({
                sessionId: acpSessionId,
                cwd: this.session.path,
                mcpServers: this.acpMcpServers,
                ...(meta ? { meta } : {})
            });
            const reported = backend.getSessionModelsMetadata(acpSessionId)?.currentModelId ?? null;
            if (reported) this.currentModelId = reported;
            if (this.retainedAmbiguousCompletions.length === 0) {
                this.settledSyntheticCommands.length = 0;
            }
        } catch (error) {
            logger.debug('[agy-acp] session/resume cursor sync failed', error);
            if (isAcpIndeterminateError(error)) {
                this.backendLost = true;
            }
        }
    }

    private currentWakeupMode(): AgyMode {
        const sessionPerm = this.session.getPermissionMode() as PermissionMode | undefined;
        const sessionModel = this.session.getModel();
        const sessionEffort = this.session.getEffort();
        const snap = this.lastSessionModeSnapshot;
        const permissionMode = snap && sessionPerm !== snap.permissionMode
            ? sessionPerm
            : (this.lastTurnMode?.permissionMode ?? sessionPerm);
        const model = snap && sessionModel !== snap.model
            ? sessionModel
            : (this.lastTurnMode?.model ?? sessionModel);
        const effort = snap && sessionEffort !== snap.effort
            ? sessionEffort
            : (this.lastTurnMode?.effort ?? sessionEffort);
        const mode: AgyMode = {
            // Auto covers only turns the user asked for, so agy's own work goes back to asking.
            permissionMode: !permissionMode || permissionMode === 'auto' ? 'request-review' : permissionMode
        };
        if (model !== undefined) mode.model = model;
        if (effort !== undefined) mode.effort = effort;
        return mode;
    }

    /**
     * Handles autonomous `agy` wakeups (background `run_command` completions,
     * subagent replies, scheduled timers) that `agy acp` runs outside any open
     * `session/prompt`. If the wakeup finishes cleanly in `transcript.jsonl`,
     * HAPI emits the converted messages and advances `agy`'s cursor via
     * `session/resume`; if it parks on a tool approval or `ask_question`, HAPI
     * reattaches an internal `session/prompt` so live ACP approvals/questions
     * and streaming take over seamlessly.
     */
    private async runReactiveWakeup(): Promise<void> {
        const session = this.session;
        const acpSessionId = this.acpSessionId;
        if (!acpSessionId || this.shouldExit) return;

        const abortController = new AbortController();
        this.reactiveWakeupAbort = abortController;
        session.onThinkingChange(true);

        let watchedStepIndex = this.pausedWakeupStepIndex ?? this.lastTranscriptStepIndex;
        let lastProgressAtMs = Date.now();
        const pollIntervalMs = Math.max(10, Math.min(this.reactivePollMs, 50));

        try {
            for (;;) {
                if (this.shouldExit || session.queue.isClosed()) {
                    session.onThinkingChange(false);
                    return;
                }
                if (abortController.signal.aborted) {
                    // Stop: nothing the wakeup left open may become a background task.
                    await this.discardStoppedWakeup();
                    this.syncTranscriptCursor();
                    if (!this.usesLiveWakeupRendering()) await this.advanceBackendCursor();
                    session.onThinkingChange(false);
                    if (session.queue.size() === 0 && !this.shouldExit) {
                        session.sendSessionEvent({ type: 'ready' });
                    }
                    return;
                }
                if (session.queue.size() > 0) {
                    return;
                }

                const nowMs = Date.now();
                const steps = readAgyTranscriptStepsAfter(this.brainDir, acpSessionId, this.lastTranscriptStepIndex);
                const inspection = inspectAgyReactiveSteps(
                    steps,
                    session.path,
                    nowMs,
                    lastProgressAtMs,
                    this.reactiveTimings
                );

                if (inspection.state === 'none') {
                    session.onThinkingChange(false);
                    return;
                }

                if (inspection.latestStepIndex > watchedStepIndex) {
                    watchedStepIndex = inspection.latestStepIndex;
                    this.pausedWakeupStepIndex = null;
                    lastProgressAtMs = nowMs;
                    await this.waitWakeupTick(acpSessionId, pollIntervalMs, abortController.signal);
                    continue;
                }

                if (inspection.state === 'completed') {
                    this.pausedWakeupStepIndex = null;
                    this.lastTranscriptStepIndex = Math.max(this.lastTranscriptStepIndex, inspection.latestStepIndex);
                    const wakeupFirstStepIndex = inspection.steps[0]?.step_index;
                    const live = this.usesLiveWakeupRendering();
                    // The live stream already rendered this wakeup: settle it before the
                    // transcript conversion would mirror its commands as synthetic ones.
                    if (live) await this.settleLiveWakeup(inspection.steps);
                    resolveAgyBackgroundTaskIds(
                        this.brainDir,
                        acpSessionId,
                        this.backgroundCommands,
                        wakeupFirstStepIndex !== undefined ? wakeupFirstStepIndex - 1 : undefined
                    );
                    this.reconcileRetainedAmbiguousCompletions(null);
                    const priorCallIds = new Set(this.backgroundCommands.map((entry) => entry.callId));
                    // Live agy completes commands by call id: the conversion may settle
                    // previously tracked commands (both synthetic and ACP-rendered) that
                    // stayed open after the live buffer flushed, without mirroring the
                    // wakeup's own new commands as synthetic cards.
                    const openBeforeConversion = new Map(
                        this.backgroundCommands.map((entry) => [entry.callId, entry.taskId] as const)
                    );
                    const tracked = live ? [...this.backgroundCommands] : this.backgroundCommands;
                    const converted = convertAgyReactiveSteps(
                        acpSessionId,
                        inspection.steps,
                        tracked,
                        this.settledReplayTaskIds
                    );
                    if (live) {
                        this.backgroundCommands.splice(
                            0,
                            Infinity,
                            ...this.backgroundCommands.filter((entry) => tracked.includes(entry))
                        );
                    }
                    this.recordDeferredTruncatedSystemSteps(inspection.steps);
                    if (this.settledReplayTaskIds.size > 0) {
                        const killedInSlice = extractKilledBackgroundTasks(inspection.steps);
                        for (const step of inspection.steps) {
                            const startedTaskId = extractAgyBackgroundTaskId(step.content);
                            if (startedTaskId) {
                                this.settledReplayTaskIds.delete(startedTaskId);
                            }
                            if (step.source === 'SYSTEM' && step.type === 'SYSTEM_MESSAGE' && !isAgyStepContentTruncated(step)) {
                                for (const completed of parseCompletedBackgroundTasks(step.content, acpSessionId)) {
                                    this.settledReplayTaskIds.delete(completed.taskId);
                                }
                            }
                        }
                        for (const killedId of killedInSlice) {
                            for (const taskId of [...this.settledReplayTaskIds]) {
                                if (matchesBackgroundTaskId(killedId, taskId)) {
                                    this.settledReplayTaskIds.delete(taskId);
                                }
                            }
                        }
                    }
                    if (!this.backgroundCommands.some((entry) => entry.synthetic) && this.settledSyntheticCommands.length === 0) {
                        this.retainedAmbiguousCompletions.length = 0;
                    }
                    if (!live) await this.advanceBackendCursor();
                    for (const msg of converted.messages) {
                        // Live mode forwards only the terminal result of a card that was already tracked open.
                        if (!live || (msg.type === 'tool_result' && openBeforeConversion.has(msg.id))) {
                            if (live && msg.type === 'tool_result') {
                                this.noteSettledFromTranscript(openBeforeConversion.get(msg.id));
                                if (!this.nativeToolNames.has(msg.id)) {
                                    this.nativeToolNames.set(msg.id, 'run_command');
                                }
                            }
                            this.forwardAgentMessage(this.showQuestionCard(msg));
                        }
                    }
                    this.registerTranscriptBackgroundTasks(priorCallIds);
                    this.retireSettledBackgroundTasks();
                    if (converted.usage) {
                        const wakeupNumTurns = inspection.steps.filter((step) =>
                            step.source === 'MODEL' && step.type === 'PLANNER_RESPONSE' && step.status === 'DONE'
                        ).length;
                        session.sendAgentMessage(
                            agyRoundSummary(converted.usage, converted.durationMs, this.currentModelId, null, wakeupNumTurns)
                        );
                    }
                    session.onThinkingChange(false);
                    if (session.queue.size() === 0 && !this.shouldExit) {
                        session.sendSessionEvent({ type: 'ready' });
                    }
                    return;
                }

                if (inspection.state === 'timed_out') {
                    // Pause idle polling without advancing completion cursors so
                    // late output under the same `SYSTEM_MESSAGE` still wakes HAPI.
                    this.pausedWakeupStepIndex = inspection.latestStepIndex;
                    if (this.usesLiveWakeupRendering()) await this.backend?.flushPendingMessageBuffers();
                    this.reconcileRetainedAmbiguousCompletions(null);
                    this.settleTranscriptBackgroundCommands(inspection.latestStepIndex, true);
                    this.recordDeferredTruncatedSystemSteps(inspection.steps);
                    session.onThinkingChange(false);
                    if (session.queue.size() === 0 && !this.shouldExit) {
                        session.sendSessionEvent({ type: 'ready' });
                    }
                    return;
                }

                if (inspection.state === 'parked_on_tool') {
                    this.pausedWakeupStepIndex = null;
                    if (this.reactiveWakeupAbort === abortController) {
                        this.reactiveWakeupAbort = null;
                    }
                    const replayAfterStepIndex = this.lastTranscriptStepIndex;
                    const mode = this.currentWakeupMode();
                    const modeHash = session.queue.modeHasher(mode);
                    await this.runTurn(AGY_WAKEUP_CONTINUE_PROMPT, mode, modeHash, [], {
                        internalWakeup: true,
                        replayAfterStepIndex
                    });
                    return;
                }

                await this.waitWakeupTick(acpSessionId, pollIntervalMs, abortController.signal);
            }
        } finally {
            if (this.reactiveWakeupAbort === abortController) {
                this.reactiveWakeupAbort = null;
            }
            // A Stop that landed while the wakeup was already settling ends with it.
            if (abortController.signal.aborted) this.discardingStoppedStarts = false;
        }
    }

    private publishAvailableModes(acpSessionId: string): void {
        const reported = this.backend?.getSessionModesMetadata(acpSessionId)?.availableModes;
        if (reported && reported.length > 0) {
            this.advertisedAgyModes = [...reported];
            this.session.client.updateMetadata((metadata) => {
                const existing = metadata.agyAvailableModes;
                if (Array.isArray(existing)
                    && existing.length === reported.length
                    && existing.every((id, index) => id === reported[index])) {
                    return metadata;
                }
                return { ...metadata, agyAvailableModes: [...reported] };
            });
            return;
        }
        this.clearAdvertisedAgyModes();
    }

    private clearAdvertisedAgyModes(): void {
        this.advertisedAgyModes = null;
        this.session.client.updateMetadata((metadata) => {
            if (metadata.agyAvailableModes === undefined) return metadata;
            const { agyAvailableModes: _modes, ...rest } = metadata;
            return rest;
        });
    }

    private recordAvailableCommands(commands: AcpAvailableCommand[]): void {
        this.hasReceivedAvailableCommands = true;
        this.cachedAvailableCommands = commands.map((command) => ({ ...command }));
        this.session.client.updateMetadata((metadata) => ({
            ...metadata,
            slashCommands: commands.map((command) => command.name)
        }));
        for (const resolve of this.availableCommandsWaiters.splice(0)) {
            resolve();
        }
    }

    private async handleListSlashCommands(): Promise<ListSlashCommandsResponse> {
        if (this.startBackendPromise) {
            await this.startBackendPromise.catch(() => {});
        }
        if (!this.hasReceivedAvailableCommands && this.backend && !this.backendLost) {
            const existing = this.backend.getAvailableCommands?.(this.acpSessionId) ?? [];
            if (existing.length > 0) {
                this.recordAvailableCommands(existing);
            } else {
                await new Promise<void>((resolve) => {
                    const waiter = () => {
                        clearTimeout(timer);
                        resolve();
                    };
                    const timer = setTimeout(() => {
                        const idx = this.availableCommandsWaiters.indexOf(waiter);
                        if (idx >= 0) this.availableCommandsWaiters.splice(idx, 1);
                        resolve();
                    }, 250);
                    timer.unref?.();
                    this.availableCommandsWaiters.push(waiter);
                });
            }
        }
        const baseCommands = await listSlashCommands('agy', this.session.path)
            .catch(() => getBuiltinSlashCommands('agy'));
        const negotiated: SlashCommand[] = this.cachedAvailableCommands.map((command) => ({
            name: command.name,
            description: command.description,
            source: 'builtin'
        }));
        return {
            success: true,
            commands: mergeSlashCommands([...baseCommands, ...negotiated])
        };
    }

    private async startBackend(resumeSessionId: string | null): Promise<void> {
        try {
            await this.startBackendOnce(resumeSessionId, false);
        } catch (error) {
            if (!(error instanceof AgyAcpSignedInAfterStartError)) throw error;
            // The user may have signed in while the failed start was still
            // running, so a fresh agy process gets one try before any fallback.
            logger.debug('[agy-acp] agy reports a sign-in after a failed start; starting agy acp again', error.cause);
            await this.startBackendOnce(resumeSessionId, true);
        }
    }

    private async startBackendOnce(resumeSessionId: string | null, freshRetry: boolean): Promise<void> {
        const startAbort = new AbortController();
        this.startBackendAbort = startAbort;
        const run = this.startBackendInner(resumeSessionId, startAbort.signal, freshRetry);
        this.startBackendPromise = run;
        try {
            await run;
        } finally {
            if (this.startBackendAbort === startAbort) {
                this.startBackendAbort = null;
            }
            if (this.startBackendPromise === run) {
                this.startBackendPromise = null;
            }
        }
    }

    private async startBackendInner(resumeSessionId: string | null, signal: AbortSignal, freshRetry: boolean): Promise<void> {
        if (this.shouldExit || signal.aborted) {
            throw new Error('ACP start aborted');
        }
        await chooseAgyTokenStorage(signal).catch((error) => {
            logger.debug('[agy-acp] Failed to choose the agy token storage', error);
        });
        if (this.shouldExit || signal.aborted) {
            throw new Error('ACP start aborted');
        }
        const session = this.session;
        const backend = this.createBackend();
        this.backend = backend;
        this.backendLost = false;
        try {
            const titleSync = this.titleSync ?? createAcpSessionTitleSync(session.client);
            this.titleSync = titleSync;
            registerAcpSessionTitleSync(backend, session.client, titleSync);
            backend.setAvailableCommandsUpdateListener?.((_sessionId, commands) => {
                this.recordAvailableCommands(commands);
            });
            backend.setUsageUpdateListener?.((message) => {
                if (this.backend !== backend) return;
                this.forwardContextUsage(message);
            });
            // The next process may not offer the same modes.
            backend.setExitListener?.(() => {
                if (this.backend === backend) this.clearAdvertisedAgyModes();
            });
            backend.setUserMessageChunkListener((text) => this.handleUserEcho(text));
            backend.onStderrError((error) => {
                logger.debug('[agy-acp] stderr error', error);
                session.sendSessionEvent({ type: 'message', message: error.message });
                this.messageBuffer.addMessage(error.message, 'status');
            });

            await backend.initialize();
            if (this.shouldExit || signal.aborted) {
                throw new Error('ACP start aborted');
            }
            await this.ensureMcpBridge(backend);
            if (this.shouldExit || signal.aborted) {
                throw new Error('ACP start aborted');
            }

            const sessionMeta = this.sessionMetaForBackend(backend);
            let acpSessionId: string | null = null;
            if (resumeSessionId) {
                const supportsResume = backend.supportsSessionResume();
                try {
                    if (!supportsResume) {
                        throw new Error('agy acp does not advertise session/resume');
                    }
                    acpSessionId = await backend.resumeSession({
                        sessionId: resumeSessionId,
                        cwd: session.path,
                        mcpServers: this.acpMcpServers,
                        ...(sessionMeta ? { meta: sessionMeta } : {})
                    }, { signal });
                } catch (error) {
                    if (supportsResume) await this.checkStartSignIn(error, signal, freshRetry);
                    if (this.shouldExit || signal.aborted) throw error;
                    logger.warn('[agy-acp] resume failed, starting a new conversation', error);
                    session.sendSessionEvent({
                        type: 'message',
                        message: 'Antigravity could not resume the conversation; starting a new one.'
                    });
                }
            }
            if (this.shouldExit || signal.aborted) {
                throw new Error('ACP start aborted');
            }
            if (!acpSessionId) {
                acpSessionId = await backend.newSession({
                    cwd: session.path,
                    mcpServers: this.acpMcpServers,
                    ...(sessionMeta ? { meta: sessionMeta } : {})
                }, { signal });
                if (this.shouldExit || signal.aborted) {
                    throw new Error('ACP start aborted');
                }
                this.backgroundCommands.length = 0;
                this.settledSyntheticCommands.length = 0;
                this.settledReplayTaskIds.clear();
                this.deferredTruncatedSystemSteps.clear();
                this.retainedAmbiguousCompletions.length = 0;
                this.nativeToolNames.clear();
                this.sessionGrants.clear();
                this.syntheticCallAliases.clear();
                this.clearBackgroundTasksSnapshot();
                this.settledFromTranscript.length = 0;
                this.stoppedWakeupCallIds.clear();
            }
            if (this.acpSessionId !== acpSessionId) {
                this.lastTranscriptStepIndex = -1;
                this.clearPriorTurnUnseenState();
                this.lastUnseenScanStepIndex = -1;
                this.pausedWakeupStepIndex = null;
                this.lastTurnTranscriptState = null;
                this.lastContextUsage = null;
                this.messagesSinceContextUsage = 0;
            }
            this.acpSessionId = acpSessionId;
            this.autoModeArmed = false;
            const reportedCommands = backend.getAvailableCommands?.(acpSessionId) ?? [];
            if (reportedCommands.length > 0) {
                this.recordAvailableCommands(reportedCommands);
            }
            this.publishAvailableModes(acpSessionId);
            this.syncTranscriptCursor();
            const supportsFork = backend.supportsSessionFork();
            const replaced = resumeSessionId !== null && acpSessionId !== resumeSessionId;
            if (replaced) this.conversationReplaced = true;
            session.onSessionFound(
                acpSessionId,
                replaced ? agyReplacedConversationExtras(session.client.getMetadata()) : undefined
            );
            if (!replaced) {
                session.client.updateMetadata((metadata) =>
                    withAgyConversationHistory(metadata, { supportsFork, replaced: false }));
            }
            emitAgySessionReady(session.client, replaced, () => this.acpSessionId === acpSessionId);
            if (resumeSessionId === acpSessionId) {
                const existingTitle = await readAgyConversationTitle(acpSessionId);
                if (this.shouldExit || signal.aborted) {
                    throw new Error('ACP start aborted');
                }
                if (existingTitle) applyAgySessionTitleFallback(session.client, existingTitle);
            }

            const reported = backend.getSessionModelsMetadata(acpSessionId)?.currentModelId ?? null;
            this.currentModelId = reported;
            // After a relaunch the resumed conversation reports the switched
            // model, not agy's default, so keep the first value.
            if (this.defaultModelId === null) this.defaultModelId = reported;
            if (reported) session.adoptReportedModel(reported);

            this.permissionHandler = new AcpPermissionHandler(
                session.client,
                backend,
                () => this.turnPermissionMode ?? (session.getPermissionMode() as PermissionMode | undefined),
                {
                    // agy titles run_command requests with the command line, so
                    // generic tool-name hints could match command text; only verified
                    // safe HAPI MCP tools auto-approve outside always-proceed.
                    autoApprovalRules: { alwaysToolNameHints: [], alwaysToolIdHints: [], exactToolNames: [] },
                    autoApproveOnce: true,
                    sessionGrants: this.sessionGrants,
                    sessionPermissionMode: () => session.getPermissionMode(),
                    requiresUser: isAgyQuestionRequest,
                    resolveAutoApproval: (request, mode) =>
                        resolveAgyHapiMcpAutoApproval(request, mode, this.nativeToolNames.get(request.toolCallId)),
                    onUserWait: () => {
                        const turn = this.turn;
                        if (!turn) return () => {};
                        return turn.generation.beginUserWait();
                    }
                }
            );
            backend.onFormElicitation((request) => this.handleQuestion(request));
            void backend.refreshSessionInfo(acpSessionId, session.path);
        } catch (error) {
            // A half-started process must not serve later turns; the next turn
            // starts agy again and resumes the previous conversation.
            this.backendLost = true;
            if (this.backend === backend) this.backend = null;
            try {
                await this.retireBackend(backend);
            } catch (retireError) {
                logger.debug('[agy-acp] Failed to retire backend after startup error', retireError);
            }
            if (!(error instanceof AgyAcpSignInError) && !(error instanceof AgyAcpSignedInAfterStartError)) {
                await this.checkStartSignIn(error, signal, freshRetry);
            }
            throw error;
        }
    }

    /**
     * Asks agy for the account state after a failed start step. Signed out
     * waits for the sign-in; signed in asks for one fresh start unless this
     * attempt already is that start.
     */
    private async checkStartSignIn(error: unknown, signal: AbortSignal, freshRetry: boolean): Promise<void> {
        if (this.shouldExit || signal.aborted || (error instanceof Error && error.name === 'AbortError')) return;
        const status = await probeAgySignIn(signal);
        if (this.shouldExit || signal.aborted) return;
        if (status === 'signed-out') {
            throw new AgyAcpSignInError(AGY_SIGN_IN_REQUIRED_MESSAGE, { cause: error });
        }
        if (status === 'signed-in' && !freshRetry) {
            throw new AgyAcpSignedInAfterStartError('agy reports a sign-in after a failed start', { cause: error });
        }
    }

    private async disconnectBackend(backend: AcpSdkBackend | null = this.backend): Promise<void> {
        if (!backend) return;
        let disconnect = this.backendDisconnects.get(backend);
        if (!disconnect) {
            disconnect = Promise.resolve(backend.disconnect({ waitForTransport: true }));
            this.backendDisconnects.set(backend, disconnect);
        }
        await disconnect;
    }

    private async cancelPendingStart(): Promise<void> {
        const startAbort = this.startBackendAbort;
        if (!startAbort) return;
        startAbort.abort();
        try {
            await this.disconnectBackend(this.backend);
        } catch (error) {
            logger.debug('[agy-acp] disconnect failed while cancelling start', error);
        }
    }

    private async relaunchBackend(): Promise<void> {
        const previous = this.backend;
        this.backend = null;
        this.handlerOwnerTurn = null;
        this.discardingStoppedStarts = false;
        if (previous) await this.retireBackend(previous);
        await this.startBackend(this.acpSessionId);
    }

    /** Stops a backend for good: late permission requests are cancelled, not approved. */
    private async retireBackend(backend: AcpSdkBackend): Promise<void> {
        this.clearAdvertisedAgyModes();
        backend.setAvailableCommandsUpdateListener?.(null);
        backend.setUsageUpdateListener?.(null);
        backend.onPermissionRequest((request) => {
            void backend.respondToPermission(request.sessionId, request, { outcome: 'cancelled' });
        });
        // Its late questions must not open cards in the next process's session.
        backend.onFormElicitation(async () => ({ action: 'cancel' }));
        const handler = this.permissionHandler;
        this.permissionHandler = null;
        await handler?.cancelAll('Antigravity stopped');
        try {
            await this.disconnectBackend(backend);
        } catch (error) {
            logger.debug('[agy-acp] disconnect failed', error);
        }
    }

    /** Apply the batch's mode and model; false when the turn must not run. */
    private async applyTurnConfig(backend: AcpSdkBackend, acpSessionId: string, mode: AgyMode): Promise<boolean> {
        if (!isPermissionModeAvailableForSession(mode.permissionMode, {
            flavor: 'agy',
            agyAvailableModes: backend.getSessionModesMetadata(acpSessionId)?.availableModes
        })) {
            this.reportTurnError(AGY_AUTO_NOT_OFFERED_MESSAGE);
            return false;
        }
        // Sent for every non-Auto turn: agy can change its mode on its own
        // (current_mode_update), which HAPI does not track.
        if (this.turn?.aborted) return false;
        const acpMode = agyAcpModeForPermission(mode.permissionMode);
        if (acpMode !== 'auto') {
            try {
                await backend.setMode(acpSessionId, acpMode);
            } catch (error) {
                this.reportTurnError(`Failed to switch Antigravity mode: ${errorMessage(error)}`);
                return false;
            }
        }

        const modelId = resolveAgyAcpModelId(mode.model, mode.effort, this.defaultModelId);
        if (modelId && modelId !== this.currentModelId) {
            try {
                await backend.setModel(acpSessionId, modelId);
                this.currentModelId = modelId;
                this.messageBuffer.addMessage(`[MODEL:${modelId}]`, 'system');
            } catch (error) {
                this.reportTurnError(`Failed to switch Antigravity model to ${modelId}: ${errorMessage(error)}`);
                return false;
            }
        }
        return true;
    }

    /** Runs right before the prompt goes out, so work agy starts by itself until then does not get Auto. */
    private async enableAutoMode(turn: AgyTurn, backend: AcpSdkBackend, acpSessionId: string): Promise<boolean> {
        this.autoModeArmed = true;
        try {
            await this.sendAcpModeWithTimeout(backend, acpSessionId, 'auto', 10_000);
            return true;
        } catch (error) {
            this.reportTurnError(`Failed to switch Antigravity mode: ${errorMessage(error)}`);
            // agy may still apply the request, even after a reset, so its mode is unknown.
            this.autoModeArmed = false;
            turn.autoReset = this.stopAgy(backend).then(() => 'lost');
            return false;
        }
    }

    private async stopAgy(backend: AcpSdkBackend): Promise<void> {
        try {
            await this.retireBackend(backend);
        } catch (error) {
            logger.debug('[agy-acp] Failed to retire backend of an Auto turn', error);
        }
    }

    /**
     * Auto belongs to the turn that asked for it, so it goes off with agy's last
     * answer: work agy starts by itself while late output drains must ask again.
     */
    private startAutoReset(turn: AgyTurn): void {
        if (!this.autoModeArmed || turn.requests.some((request) => request.answeredAt === null)) return;
        turn.autoReset = this.sendAutoReset({ afterAnswer: true });
    }

    private async sendAutoReset(options?: { afterAnswer?: boolean }): Promise<'done' | 'refused' | 'lost'> {
        this.autoModeArmed = false;
        const { backend, acpSessionId } = this;
        if (!backend) return 'lost';
        let outcome: 'refused' | 'lost' = 'lost';
        if (!this.backendLost && acpSessionId && backend.isTransportAlive()) {
            try {
                await this.sendAcpModeWithTimeout(backend, acpSessionId, 'default', 10_000, options);
                return 'done';
            } catch (error) {
                logger.warn('[agy-acp] Failed to reset Auto mode; stopping agy', error);
                outcome = 'refused';
            }
        }
        // Stopped before late output ends, because agy could start work in Auto
        // until then. Output that has arrived is still shown. A closed transport
        // does not prove the process is gone.
        await this.stopAgy(backend);
        return outcome;
    }

    /** The turn's own end still reads the stopped backend, so it is dropped only here. */
    private async finishAutoReset(turn: AgyTurn): Promise<void> {
        if (this.autoModeArmed) turn.autoReset = this.sendAutoReset();
        const outcome = await turn.autoReset;
        if (!outcome || outcome === 'done') return;
        this.backendLost = true;
        this.backend = null;
        this.handlerOwnerTurn = null;
        this.discardingStoppedStarts = false;
        if (outcome === 'refused') {
            this.session.sendSessionEvent({
                type: 'message',
                message: 'Antigravity did not leave Auto mode, so HAPI stopped it. Your next message starts it again.'
            });
        }
    }

    private async sendAcpModeWithTimeout(
        backend: AcpSdkBackend,
        acpSessionId: string,
        acpMode: string,
        timeoutMs: number,
        options?: { afterAnswer?: boolean }
    ): Promise<void> {
        let timer: ReturnType<typeof setTimeout> | null = null;
        try {
            await Promise.race([
                backend.setMode(acpSessionId, acpMode, options),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(new Error(`session/set_mode timed out after ${timeoutMs}ms`)), timeoutMs);
                })
            ]);
        } finally {
            if (timer) clearTimeout(timer);
        }
    }

    private async runTurn(
        message: string,
        mode: AgyMode,
        modeHash: string,
        localIds: string[],
        opts: { internalWakeup?: boolean; replayAfterStepIndex?: number } = {}
    ): Promise<void> {
        const internalWakeup = opts.internalWakeup === true;
        const swarmBoardCommand = !internalWakeup ? parseAgySwarmBoardCommand(message) : null;
        const session = this.session;
        if (!internalWakeup) {
            if (!swarmBoardCommand) {
                applyAgySessionTitleFallback(session.client, message);
            }
            this.lastTurnMode = mode;
            this.lastSessionModeSnapshot = {
                permissionMode: session.getPermissionMode() as PermissionMode | undefined,
                model: session.getModel(),
                effort: session.getEffort()
            };
        }
        session.onThinkingChange(true);
        this.turnPermissionMode = mode.permissionMode;
        let releaseSteerWait!: () => void;
        const steerWaitReleased = new Promise<void>((resolve) => { releaseSteerWait = resolve; });
        let acknowledged = false;
        let answerMain!: () => void;
        const mainAnswered = new Promise<void>((resolve) => { answerMain = resolve; });
        const restoreIfUserTurn = () => {
            if (!internalWakeup) this.restorePrompt(turn, message);
        };
        const turn: AgyTurn = {
            modeHash,
            steerConfigKey: agyTurnConfigKey(mode),
            aborted: false,
            stopReason: null,
            sentAt: null,
            sentAfter: null,
            answeredAt: null,
            generation: new GenerationClock(),
            openCommands: new Set(),
            bgTaskDescriptions: new Map(),
            bgCommandLines: new Map(),
            commandCallIds: [],
            commandArrivalOrder: [],
            priorBackgroundCallIds: new Set(this.backgroundCommands.map((entry) => entry.callId)),
            deferredLiveCommandCalls: new Map(),
            corroboratedSyntheticMatches: 0,
            turnStartStepIndex: this.lastTranscriptStepIndex,
            streamedTextCounts: new Map(),
            numTurns: undefined,
            transcriptNumTurns: undefined,
            usage: null,
            requests: [{ steerLocalId: null, answeredAt: null, usage: null }],
            sawActivity: false,
            stalled: false,
            stalledLive: false,
            // AgySession does not acknowledge on dequeue so startup failures
            // leave messages queued. A prompt counts as delivered once
            // `session/prompt` is dispatched (agy 1.5.11 suppresses
            // `user_message_chunk` for the client's own prompts), or when it
            // goes back to the composer.
            acknowledge: () => {
                if (acknowledged || localIds.length === 0) return;
                acknowledged = true;
                session.client.emitMessagesConsumed(localIds);
            },
            steers: [],
            steersTaken: 0,
            mainAnswered,
            answerMain,
            steerAnswers: [],
            promptEcho: { text: normalizeEcho(message), echo: '', done: false },
            promptTranscriptText: normalizeTranscriptText(message),
            steerSignals: [],
            promptAfterStepIndex: null,
            steerTranscriptCursor: -1,
            promptStepIndex: null,
            ambiguousPromptStepIndex: null,
            promptRefused: false,
            ingestedUserStepIndices: new Set(),
            observedPostPromptEmptyStepIndices: [],
            pendingSteerTranscriptRows: [],
            steerTranscriptTimer: null,
            answeredSteers: [],
            cancelledSteers: [],
            abandonSteers: [],
            releaseSteerWait,
            steerWaitReleased,
            autoReset: null
        };
        // Registered before any await so Stop can reach the turn while agy
        // restarts or switches settings.
        this.turn = turn;
        try {
            if (swarmBoardCommand) {
                if (!this.acpSessionId && (this.backendLost || !this.backend || !this.backend.isTransportAlive())) {
                    try {
                        await this.relaunchBackend();
                    } catch {
                        // Best-effort session discovery; formatAgySwarmBoard handles null acpSessionId.
                    }
                }
                if (turn.aborted) {
                    restoreIfUserTurn();
                    return;
                }
                turn.acknowledge();
                this.messageBuffer.addMessage(message, 'user');
                const boardMarkdown = formatAgySwarmBoard(
                    this.brainDir,
                    this.acpSessionId ?? session.sessionId,
                    swarmBoardCommand
                );
                this.forwardAgentMessage({ type: 'text', text: boardMarkdown });
                return;
            }
            let relaunched = false;
            if (this.backendLost || !this.backend || !this.backend.isTransportAlive()) {
                try {
                    await this.relaunchBackend();
                    relaunched = true;
                } catch (error) {
                    if (!turn.aborted && !this.shouldExit) {
                        this.reportTurnError(`Failed to restart Antigravity: ${errorMessage(error)}`);
                    }
                    restoreIfUserTurn();
                    return;
                }
            }
            const backend = this.backend;
            const acpSessionId = this.acpSessionId;
            if (!backend || !acpSessionId || turn.aborted) {
                restoreIfUserTurn();
                return;
            }
            if (!await this.applyTurnConfig(backend, acpSessionId, mode) || turn.aborted) {
                restoreIfUserTurn();
                return;
            }
            let turnStartStepIndex = this.lastTranscriptStepIndex;
            let commandWindowAfterStepIndex = turnStartStepIndex;
            // Live agy does not replay a preempted wakeup into this prompt: it
            // settles on its own handler turn, and this turn's window starts after it.
            // The boundary is taken once the pre-prompt drain is done, right before the
            // handler swap, so a command the wakeup starts during that wait is settled too.
            const live = this.usesLiveWakeupRendering();
            const beginWindow = async (): Promise<void> => {
                const preSyncStepIndex = this.lastTranscriptStepIndex;
                this.syncTranscriptCursor(!relaunched);
                turnStartStepIndex = this.lastTranscriptStepIndex;
                const freshBoundary = readFreshAgyTranscriptLatestStepIndex(this.brainDir, acpSessionId);
                try {
                    this.reconcilePriorUnseenBeforeTurn(acpSessionId, freshBoundary);
                } catch (error) {
                    logger.debug('[agy-acp] pre-turn unseen user-row scan failed', error);
                }
                turn.promptAfterStepIndex = freshBoundary;
                if (freshBoundary !== null) this.watchSteerTranscript(turn);
                commandWindowAfterStepIndex = turnStartStepIndex;
                const baseAfterStep = Math.min(
                    opts.replayAfterStepIndex ?? preSyncStepIndex,
                    preSyncStepIndex,
                    turnStartStepIndex
                );
                // Only rows from a pending autonomous `SYSTEM_MESSAGE` wakeup onward
                // can be replayed into this prompt; earlier rows are late-flushed steps
                // from the already-completed previous turn. Live prompts get no replay.
                const firstWakeupStep = !relaunched && (!live || internalWakeup) && baseAfterStep < turnStartStepIndex
                    ? readAgyTranscriptStepsAfter(this.brainDir, acpSessionId, baseAfterStep)
                        .find((step) => step.source === 'SYSTEM' && step.type === 'SYSTEM_MESSAGE')
                    : undefined;
                if (live) {
                    // A reattached wakeup is the same wakeup: its commands count as this turn's, so a Stop retires them too.
                    if (internalWakeup && this.handlerOwnerTurn) turn.commandCallIds.push(...this.handlerOwnerTurn.commandCallIds);
                    await (turn.aborted ? this.discardStoppedWakeup() : this.settleLiveWakeup());
                }
                if (firstWakeupStep) {
                    commandWindowAfterStepIndex = Math.max(baseAfterStep, firstWakeupStep.step_index - 1);
                }
                turn.turnStartStepIndex = commandWindowAfterStepIndex;
                turn.priorBackgroundCallIds = new Set(this.backgroundCommands.map((entry) => entry.callId));
                resolveAgyBackgroundTaskIds(this.brainDir, acpSessionId, this.backgroundCommands, commandWindowAfterStepIndex);
                for (const entry of this.backgroundCommands) {
                    if (!entry.taskId && entry.maxStepIndex === undefined) {
                        entry.maxStepIndex = commandWindowAfterStepIndex;
                    }
                }
            };
            const autoTurn = mode.permissionMode === 'auto';
            let autoReady = false;
            const prepareForPrompt = async (): Promise<void> => {
                if (live) await beginWindow();
                if (autoTurn && !turn.aborted) autoReady = await this.enableAutoMode(turn, backend, acpSessionId);
            };
            const prompt: PromptContent[] = await buildAgyPromptContent(backend, message, mode.imageAttachments, {
                sessionId: session.client.sessionId,
                onNotice: (notice) => {
                    session.sendSessionEvent({ type: 'message', message: notice });
                    this.messageBuffer.addMessage(notice, 'status');
                }
            });
            turn.promptEcho.text = normalizeEcho(promptTextForEcho(prompt));
            turn.promptTranscriptText = promptTextForTranscript(prompt);
            if (turn.aborted) {
                restoreIfUserTurn();
                return;
            }
            if (!live) await beginWindow();
            if (!internalWakeup) {
                this.messageBuffer.addMessage(message, 'user');
            }
            session.client.updateAgentState((state) => ({ ...state, steeringActive: true }));
            // A wakeup reattach has no user input of its own to tie a reply to.
            const stopStallWatch = internalWakeup ? () => {} : this.watchStalledTurn(turn, backend, acpSessionId);
            try {
                const promptSent = await backend.prompt(acpSessionId, prompt, (update) => this.handleTurnUpdate(turn, update), {
                    beforeHandlerSwap: prepareForPrompt,
                    shouldSend: () => !autoTurn || (autoReady && !turn.aborted),
                    timing: {
                        onSent: () => {
                            turn.sentAt = Date.now();
                            turn.sentAfter = { acpSessionId, stepIndex: turnStartStepIndex };
                            // agy 1.5.11 suppresses `user_message_chunk` for
                            // the client's own `session/prompt`, so waiting for
                            // an echo or first output leaves the message stuck
                            // in `Queued` while the model is thinking.
                            if (!turn.aborted) turn.acknowledge();
                        },
                        onAnswered: () => {
                            stopStallWatch();
                            turn.answeredAt = Date.now();
                            turn.requests[0]!.answeredAt = turn.answeredAt;
                            turn.answerMain();
                            this.startAutoReset(turn);
                        }
                    }
                });
                if (promptSent === false) {
                    // Stopped, or agy refused Auto.
                    restoreIfUserTurn();
                    return;
                }
                // agy answers a cancel with a normal `cancelled` result; with no
                // output yet, the prompt goes back to the composer.
                if (turn.stopReason === 'cancelled' && !turn.sawActivity && turn.steersTaken === 0) {
                    restoreIfUserTurn();
                } else {
                    turn.acknowledge();
                }
            } catch (error) {
                logger.warn('[agy-acp] prompt failed', error);
                if (isAcpIndeterminateError(error)) {
                    this.backendLost = true;
                } else if (
                    !turn.aborted
                    && !turn.stalled
                    && !turn.sawActivity
                    && turn.steersTaken === 0
                    && turn.promptEcho.echo.length === 0
                ) {
                    // Explicit JSON-RPC refusal before any echo, output, or
                    // steer: agy never recorded this prompt in its transcript.
                    turn.promptRefused = true;
                }
                if (!turn.aborted && !turn.stalled) {
                    this.reportTurnError(`Antigravity prompt failed: ${errorMessage(error)}`);
                }
                // The transcript shows that agy finished a stalled prompt.
                if (!turn.sawActivity && turn.steersTaken === 0 && !turn.stalled) restoreIfUserTurn();
                else turn.acknowledge();
            } finally {
                stopStallWatch();
            }
            // A steer makes agy answer the request it interrupts right away
            // (end_turn) while the turn goes on under the steer, so the turn
            // ends only when every open request has settled. Steers sent
            // during this wait extend it.
            await this.waitForSteers(turn);
            this.flushDeferredLiveCommandCalls(turn, true);
            // A stalled turn finished in the transcript, so it is reconciled like an answered one.
            const finished = !turn.aborted && (!this.backendLost || turn.stalled);
            if (finished) {
                this.syncTurnTranscriptCursor(turn, turnStartStepIndex, internalWakeup ? commandWindowAfterStepIndex : undefined);
            }
            this.closeBackgroundCommands(turn, commandWindowAfterStepIndex, false, internalWakeup);
            if (finished) {
                this.reconcileRetainedAmbiguousCompletions(turn, true);
                // No idle watcher runs after a stalled turn, so also settle what ended after its first reply.
                this.settleTranscriptBackgroundCommands(turn.stalled ? undefined : this.lastTranscriptStepIndex, turn.stalled);
                if (this.retainedAmbiguousCompletions.length === 0) {
                    this.settledSyntheticCommands.length = 0;
                }
            }
        } finally {
            if (turn.aborted) {
                // The stopped activity ends here: discard its late starts before ready.
                await this.discardStoppedWakeup(turn);
                this.syncTranscriptCursor();
            }
            this.questionLabels.clear();
            // After a Stop or a lost agy process, agy may have dropped a steer
            // it had not echoed yet.
            const endedCleanly = !turn.aborted && !this.backendLost;
            this.stopSteerTranscriptWatch(turn);
            this.reconcileSteerTranscriptSafely(turn);
            this.recordUnseenTurnUserRowsSafely(turn);
            // The point comes from the prompt's own confirmed row only: the
            // first USER_INPUT row after dispatch can be a delayed steer row
            // of the previous turn.
            if (turn.sentAfter) this.recordHistoryPoint(localIds[0], turn.promptStepIndex);
            for (const hold of turn.cancelledSteers) {
                hold();
            }
            for (const steer of turn.answeredSteers) {
                if (endedCleanly) steer.accept();
                else steer.hold();
            }
            turn.answerMain();
            if (this.turn === turn) this.turn = null;
            session.client.updateAgentState((state) => ({ ...state, steeringActive: false }));
            this.turnPermissionMode = undefined;
            // agy's processed turn usage adds up every model call of a request,
            // so it goes to the response footer; ACP context snapshots are
            // forwarded separately as zero-token `token_count` events.
            if (turn.usage) {
                // agy's own time: HAPI's waits before sending and for late
                // output are not part of it.
                const durationMs = turn.sentAt !== null && turn.answeredAt !== null
                    ? Math.max(0, turn.answeredAt - turn.sentAt)
                    : null;
                const generationMs = turn.generation.generationMs(turn.sentAt, turn.answeredAt);
                // agy may never have read a steer held as indeterminate, so only
                // an accepted one starts a segment.
                const confirmed = turn.requests.filter((request) => request.steerLocalId === null || request.confirmed);
                session.sendAgentMessage(agyRoundSummary(turn.usage, durationMs, this.currentModelId, generationMs, turn.numTurns ?? turn.transcriptNumTurns ?? null,
                    agyRoundSegments(turn.sentAt, confirmed, turn.generation)));
                this.messagesSinceContextUsage += 1;
            }
            if (
                this.lastContextUsage
                && this.lastContextUsage.model === this.currentModelId
                && this.messagesSinceContextUsage >= CONTEXT_USAGE_REEMIT_AFTER_MESSAGES
            ) {
                this.forwardContextUsage({
                    type: 'usage',
                    inputTokens: 0,
                    outputTokens: 0,
                    contextTokens: this.lastContextUsage.contextTokens,
                    ...(this.lastContextUsage.contextWindow !== undefined
                        ? { contextWindow: this.lastContextUsage.contextWindow }
                        : {})
                });
            }
            await this.finishAutoReset(turn);
            session.onThinkingChange(false);
            await this.permissionHandler?.cancelAll('Prompt finished');
            if (session.queue.size() === 0 && !this.shouldExit) {
                session.sendSessionEvent({ type: 'ready' });
            }
        }
    }

    /** Records where a fork before this prompt has to cut. Messages batched behind the first one share its turn. */
    private recordHistoryPoint(localId: string | undefined, promptStepIndex: number | null): void {
        if (!localId || promptStepIndex === null || !this.backend?.supportsSessionFork()) return;
        // The point is the step before the prompt's own row; at step 0 or
        // lower there is no earlier turn to keep.
        if (promptStepIndex <= 1) return;
        this.session.client.updateMetadata((metadata) => withAgyHistoryPoint(metadata, localId, promptStepIndex - 1));
    }

    private async handleFork(payload: unknown): Promise<ForkConversationRpcResult> {
        const requested = (payload as { messageLocalId?: unknown } | null | undefined)?.messageLocalId;
        const messageLocalId = typeof requested === 'string' ? requested : undefined;
        if (this.conversationReplaced) throw new Error('Conversation history is diverged; refuse further fork/rewind');
        if (this.turn || this.reactiveWakeupAbort) throw new Error('Session is busy');
        const backend = this.backend;
        const acpSessionId = this.acpSessionId;
        if (acpSessionId && (!backend || this.backendLost || !backend.isTransportAlive())) {
            // The next prompt starts agy again, and a fork at that prompt
            // copies the same turns this fork would have.
            throw new Error('Antigravity is not running. Send a message to start it again, then fork at that message.');
        }
        if (!backend || !acpSessionId) {
            throw new Error('Antigravity session is not ready');
        }
        // A latest-turn fork copies the conversation as it stands when agy forks
        // it, while the hub copies the newer HAPI transcript once this returns;
        // a wakeup that starts in between would leave the child with messages
        // its native copy never saw.
        const stepIndexAtFork = messageLocalId === undefined
            ? readLatestAgyTranscriptStepIndex(this.brainDir, acpSessionId)
            : null;
        const nativeSessionId = await this.forkConversation(backend, acpSessionId, messageLocalId);
        // The hub starts the child in its own agy process.
        await backend.closeSession(nativeSessionId).catch((error: unknown) => {
            logger.debug('[agy-acp] closing the forked session failed', error);
        });
        if (stepIndexAtFork !== null && (this.turn || this.reactiveWakeupAbort
            || readLatestAgyTranscriptStepIndex(this.brainDir, acpSessionId) > stepIndexAtFork)) {
            throw new Error('Session is busy');
        }
        return { nativeSessionId };
    }

    /** Copies the conversation, ending before `messageLocalId` when given. */
    private async forkConversation(backend: AcpSdkBackend, acpSessionId: string, messageLocalId?: string): Promise<string> {
        const stepBeforePrompt = messageLocalId === undefined
            ? undefined
            : this.session.client.getMetadata()?.conversationHistoryIndexes?.[messageLocalId];
        if (messageLocalId !== undefined && stepBeforePrompt === undefined) {
            throw new Error(`No native history point for message ${messageLocalId}`);
        }
        const meta = this.sessionMetaForBackend(backend);
        return await backend.forkSession({
            sessionId: acpSessionId,
            cwd: this.session.path,
            mcpServers: this.acpMcpServers,
            ...(meta ? { meta } : {})
        }, stepBeforePrompt === undefined ? undefined : agyStepMessageId(stepBeforePrompt));
    }

    /**
     * agy sends nothing more for a command it moved to the background: its
     * completion arrives inside a later prompt's stream. Until then the card
     * would spin, so it shows the command as running in the background; the
     * real result replaces this one when it comes.
     */
    private closeBackgroundCommands(
        turn: AgyTurn,
        turnStartStepIndex: number,
        idle = false,
        internal = false,
        idleWakeupSteps?: AgyTranscriptStep[]
    ): void {
        if (turn.stalled ? turn.aborted : this.backendLost || (!idle && (turn.aborted || turn.stopReason !== 'end_turn'))) return;
        const openIds = [...turn.openCommands].sort((a, b) => {
            const ordA = turn.commandCallIds.indexOf(a);
            const ordB = turn.commandCallIds.indexOf(b);
            return (ordA >= 0 ? ordA : Number.MAX_SAFE_INTEGER) - (ordB >= 0 ? ordB : Number.MAX_SAFE_INTEGER);
        });
        // Live agy normally completes a wakeup's commands by call id, so preempted
        // and reattached wakeups stay unmatched rather than guessing a timing window.
        // A completed idle wakeup has an explicit transcript slice (`idleWakeupSteps`),
        // so its commands can bind unambiguously to task ids for later transcript-only
        // kills or completions. A prompt turn's own commands bind only to rows after
        // its USER_INPUT (not yet flushed: left unmatched).
        const live = turn.stalled ? turn.stalledLive : this.usesLiveWakeupRendering();
        let bindFrom: number | null;
        let turnSteps: AgyTranscriptStep[];
        if (idle) {
            if (idleWakeupSteps && idleWakeupSteps.length > 0 && openIds.length > 0) {
                bindFrom = idleWakeupSteps[0]!.step_index - 1;
                turnSteps = idleWakeupSteps;
            } else {
                bindFrom = null;
                turnSteps = [];
            }
        } else if (live && internal) {
            bindFrom = null;
            turnSteps = [];
        } else {
            bindFrom = turnStartStepIndex;
            turnSteps = openIds.length > 0 && this.acpSessionId
                ? readAgyTranscriptStepsAfter(this.brainDir, this.acpSessionId, turnStartStepIndex)
                : [];
            if (live) {
                const own = turnSteps.findIndex((step) => step.source === 'USER_EXPLICIT' && step.type === 'USER_INPUT');
                turnSteps = own >= 0 ? turnSteps.slice(own) : [];
                bindFrom = own >= 0 ? turnSteps[0]!.step_index : null;
            }
        }
        const records = extractAgyBackgroundCommandRecords(turnSteps);
        if (bindFrom !== null && openIds.length > 0 && this.acpSessionId && this.backgroundCommands.some((entry) => !entry.taskId)) {
            resolveAgyBackgroundTaskIds(this.brainDir, this.acpSessionId, this.backgroundCommands, turnStartStepIndex);
        }
        const claimedTaskIds = new Set<string>(
            this.backgroundCommands
                .map((entry) => entry.taskId)
                .filter((taskId): taskId is string => Boolean(taskId))
        );
        const ownedStepLimit = this.lastTranscriptStepIndex;
        const ownedTurnSteps = turnSteps.filter((step) => step.step_index <= ownedStepLimit);
        const completedByTaskId = new Map<string, AgyCompletedBackgroundTask>();
        if (this.acpSessionId) {
            for (const step of ownedTurnSteps) {
                if (step.source !== 'SYSTEM' || step.type !== 'SYSTEM_MESSAGE' || isAgyStepContentTruncated(step)) {
                    continue;
                }
                for (const parsed of parseCompletedBackgroundTasks(step.content, this.acpSessionId)) {
                    completedByTaskId.set(parsed.taskId, parsed);
                }
            }
        }
        const killedTaskIds = extractKilledBackgroundTasks(ownedTurnSteps);

        const openSet = new Set(openIds);
        const finishedOrdinals = turn.commandCallIds
            .map((callId, ordIdx) => (!openSet.has(callId) ? ordIdx : -1))
            .filter((ordIdx) => ordIdx >= 0);

        let registeredAny = false;
        let retiredAny = false;
        for (let idx = 0; idx < openIds.length; idx += 1) {
            const id = openIds[idx]!;
            const existing = this.backgroundCommands.find((entry) => entry.callId === id);
            const isPriorCall = existing !== undefined || turn.priorBackgroundCallIds.has(id);
            const callOrdinal = turn.commandCallIds.indexOf(id);
            const ordinalInTurn = !isPriorCall && callOrdinal >= 0 ? callOrdinal : undefined;
            const commandLine = turn.bgCommandLines.get(id);
            let taskId = existing?.taskId;
            if (bindFrom !== null && !isPriorCall) {
                const idleCountsMatch = !idle || turn.commandCallIds.length === records.length;
                if (idleCountsMatch) {
                    const reservedOrdinals = new Set<number>(finishedOrdinals);
                    for (let otherIdx = 0; otherIdx < openIds.length; otherIdx += 1) {
                        if (otherIdx === idx) continue;
                        const otherId = openIds[otherIdx]!;
                        if (
                            turn.priorBackgroundCallIds.has(otherId)
                            || this.backgroundCommands.some((entry) => entry.callId === otherId)
                        ) {
                            continue;
                        }
                        const otherOrdinal = turn.commandCallIds.indexOf(otherId);
                        if (otherOrdinal >= 0) {
                            reservedOrdinals.add(otherOrdinal);
                        }
                    }
                    taskId = matchAgyBackgroundTaskId(records, ordinalInTurn, commandLine, claimedTaskIds, reservedOrdinals);
                } else if (commandLine !== undefined) {
                    const sameCmdOpenCount = openIds.filter((otherId) =>
                        !turn.priorBackgroundCallIds.has(otherId)
                        && !this.backgroundCommands.some((entry) => entry.callId === otherId)
                        && turn.bgCommandLines.get(otherId) === commandLine
                    ).length;
                    if (sameCmdOpenCount === 1) {
                        taskId = matchAgyBackgroundTaskId(records, undefined, commandLine, claimedTaskIds);
                    }
                }
                if (taskId) claimedTaskIds.add(taskId);
            }

            const completed = taskId ? completedByTaskId.get(taskId) : undefined;
            const killed = !completed && (
                killedTaskIds.has(id)
                || (taskId !== undefined && [...killedTaskIds].some((killedId) => matchesBackgroundTaskId(killedId, taskId)))
            );

            if (completed || killed) {
                const bgIdx = this.backgroundCommands.findIndex((entry) => entry.callId === id);
                if (bgIdx >= 0) this.backgroundCommands.splice(bgIdx, 1);
                if (this.activeBgTasks.delete(id)) retiredAny = true;
                this.noteSettledFromTranscript(taskId);
                if (!this.nativeToolNames.has(id)) {
                    this.nativeToolNames.set(id, 'run_command');
                }
                if (completed) {
                    this.forwardAgentMessage(
                        this.showQuestionCard(buildAgyBackgroundCompletionToolResult(id, completed))
                    );
                } else {
                    this.forwardAgentMessage(
                        this.showQuestionCard(buildAgyBackgroundKilledToolResult(id))
                    );
                }
                continue;
            }

            if (!existing) {
                this.backgroundCommands.push(bindFrom === null || (idle && !taskId)
                    ? {
                        callId: id,
                        ...(commandLine !== undefined ? { commandLine } : {})
                    }
                    : idle
                        ? {
                            callId: id,
                            afterStepIndex: bindFrom,
                            ...(commandLine !== undefined ? { commandLine } : {}),
                            taskId
                        }
                        : {
                            callId: id,
                            afterStepIndex: bindFrom,
                            ...(ordinalInTurn !== undefined ? { ordinalInTurn } : {}),
                            ...(finishedOrdinals.length > 0 ? { reservedOrdinals: [...finishedOrdinals] } : {}),
                            ...(commandLine !== undefined ? { commandLine } : {}),
                            ...(taskId ? { taskId } : {})
                        });
            } else {
                if (taskId && !existing.taskId) {
                    existing.taskId = taskId;
                }
                if (commandLine !== undefined && !existing.commandLine) {
                    existing.commandLine = commandLine;
                }
                // Idle Stop dismissed this running task from the indicator; keep it
                // tracked for eventual settlement without surfacing it again.
                if (existing.dismissedFromIndicator) {
                    continue;
                }
            }
            const placeholder = convertAgentMessage(
                { type: 'tool_result', id, output: AGY_BACKGROUND_COMMAND_RESULT, status: 'completed' },
                this.currentModelId
            );
            if (placeholder) this.session.sendAgentMessage(placeholder);

            const description = turn.bgTaskDescriptions.get(id);
            if (description !== undefined) {
                this.activeBgTasks.set(id, description);
                registeredAny = true;
            }
        }
        this.recordDeferredTruncatedSystemSteps(ownedTurnSteps);
        // The background-task indicator mirrors these cards: emit the updated
        // snapshot if we added running background commands or retired any that
        // already settled within the turn.
        if (registeredAny || retiredAny) this.emitBackgroundTasksSnapshot();
        turn.openCommands.clear();
        turn.bgCommandLines.clear();
    }

    /**
     * A live wakeup ends: seal its text and close the commands it left running,
     * which belong to the turn that still owns the handler. A call whose start
     * was deferred is emitted as new first. A stopped wakeup is discarded instead.
     */
    private async settleLiveWakeup(wakeupSteps?: AgyTranscriptStep[]): Promise<void> {
        if (this.discardingStoppedStarts) return this.discardStoppedWakeup();
        await this.backend?.flushPendingMessageBuffers();
        const turn = this.handlerOwnerTurn;
        this.handlerOwnerTurn = null;
        if (!turn) return;
        this.flushDeferredLiveCommandCalls(turn);
        const wakeupAfterStep = wakeupSteps && wakeupSteps.length > 0 ? wakeupSteps[0]!.step_index - 1 : 0;
        this.closeBackgroundCommands(turn, wakeupAfterStep, true, false, wakeupSteps);
        turn.deferredLiveCommandCalls.clear();
        turn.openCommands.clear();
    }

    private rememberStoppedWakeupCall(agentId: string): void {
        this.stoppedWakeupCallIds.add(agentId);
        for (const id of this.stoppedWakeupCallIds) {
            if (this.stoppedWakeupCallIds.size <= 64) break;
            this.stoppedWakeupCallIds.delete(id);
        }
    }

    /** Stop: drop what the stopped wakeup left open, and remember its commands so a late start of one is dropped. */
    private async discardStoppedWakeup(abortedTurn: AgyTurn | null = null): Promise<void> {
        await this.backend?.flushPendingMessageBuffers();
        const owner = this.handlerOwnerTurn;
        this.handlerOwnerTurn = null;
        this.discardingStoppedStarts = false;
        // Without a live handler (never live, or the process was restarted) there is nothing more to retire.
        if (!this.usesLiveWakeupRendering()) return;
        for (const turn of new Set([owner, abortedTurn])) {
            if (!turn) continue;
            for (const id of [...turn.commandCallIds, ...turn.deferredLiveCommandCalls.keys()]) {
                this.rememberStoppedWakeupCall(parseToolCallLifetimeId(id) ?? id);
                const tracked = this.backgroundCommands.findIndex((entry) => entry.callId === id);
                if (tracked >= 0) this.backgroundCommands.splice(tracked, 1);
                this.noteBackgroundTaskSettled(id);
            }
            for (const id of turn.openCommands) this.rememberStoppedWakeupCall(parseToolCallLifetimeId(id) ?? id);
            turn.deferredLiveCommandCalls.clear();
            turn.openCommands.clear();
        }
    }

    private noteSettledFromTranscript(taskId: string | undefined): void {
        if (!taskId || this.settledFromTranscript.includes(taskId)) return;
        this.settledFromTranscript.push(taskId);
        if (this.settledFromTranscript.length > 8) this.settledFromTranscript.shift();
    }

    /** A result-only ACP update that names a command whose card the transcript already ended. */
    private isSettledFromTranscript(message: Extract<AgentMessage, { type: 'tool_result' }>): boolean {
        const agentId = parseToolCallLifetimeId(message.id) ?? message.id;
        // Kept until evicted: agy task ids are unique per session and a terminal update can repeat.
        return this.settledFromTranscript.some(
            (taskId) => agentId === taskId || agentId === taskId.slice(taskId.lastIndexOf('/') + 1)
        );
    }

    private usesLiveWakeupRendering(): boolean {
        const backend = this.backend;
        return !!backend && supportsAgyLiveIdleWakeups(backend.getAgentVersion()) && backend.hasMessageHandler();
    }

    private async waitForSteers(turn: AgyTurn): Promise<void> {
        while (turn.steers.length > 0) {
            const pending = [...turn.steers];
            const released = await Promise.race([
                Promise.allSettled(pending).then(() => false),
                turn.steerWaitReleased.then(() => true)
            ]);
            if (released) return;
            turn.steers = turn.steers.filter((steer) => !pending.includes(steer));
        }
    }

    /**
     * The hub RPC is answered once the steer request is written: the request
     * itself only completes with the turn, past the hub's RPC timeout.
     */
    private async handleSteer(payload: unknown): Promise<{ steered: boolean; error?: string }> {
        const session = this.session;
        const localId = typeof (payload as { localId?: unknown } | null)?.localId === 'string'
            ? (payload as { localId: string }).localId
            : '';
        if (!localId) return { steered: false, error: 'Missing localId' };
        const backend = this.backend;
        const acpSessionId = this.acpSessionId;
        const turn = this.turn;
        if (!turn || turn.aborted || turn.autoReset || !backend || !acpSessionId || this.shouldExit) {
            return { steered: false, error: 'No active steerable turn' };
        }
        // agy rejects a prompt while an approval or a question is open.
        if (this.permissionHandler?.hasPendingRequests()) {
            return { steered: false, error: 'Antigravity is waiting for your approval or answer; respond to it, then steer' };
        }
        const reserved = reserveQueuedSteer(session.queue, localId, (item) => agyTurnConfigKey(item.mode) === turn.steerConfigKey);
        if ('error' in reserved) return reserved;
        const { reservation: taken } = reserved;
        if (!await session.client.setSteerDeliveryState([localId], 'dispatching')) {
            session.queue.markReservationIndeterminate(taken);
            session.client.emitSteerIndeterminate([localId]);
            return { steered: false, error: 'Steer state is indeterminate' };
        }
        let resolved = false;
        let steerCounted = false;
        const request: AgyTurnRequest = { steerLocalId: localId, answeredAt: null, usage: null };
        let forgetEcho = () => {};
        const accept = () => {
            if (resolved) return;
            resolved = true;
            if (!session.queue.commitReservation(taken)) return;
            request.confirmed = true;
            this.messageBuffer.addMessage(taken.item.message, 'user');
            session.client.emitMessagesConsumed([localId], { steered: true });
        };
        const holdIndeterminate = () => {
            if (resolved) return;
            if (session.queue.markReservationIndeterminate(taken)) {
                session.client.emitSteerIndeterminate([localId]);
            }
        };
        const markIndeterminate = () => {
            if (resolved) return;
            resolved = true;
            if (session.queue.markReservationIndeterminate(taken)) {
                session.client.emitSteerIndeterminate([localId]);
            }
        };
        const restoreQueued = async (): Promise<void> => {
            if (resolved) return;
            resolved = true;
            forgetEcho();
            turn.requests = turn.requests.filter((entry) => entry !== request);
            if (steerCounted) {
                steerCounted = false;
                turn.steersTaken -= 1;
            }
            if (!taken.originIndeterminate
                && !await session.client.setSteerDeliveryState([localId], 'queued')) {
                if (session.queue.markReservationIndeterminate(taken)) {
                    session.client.emitSteerIndeterminate([localId]);
                }
                return;
            }
            if (taken.state !== 'dispatching' || !session.queue.restoreReservation(taken)) {
                session.client.emitSteerIndeterminate([localId]);
            }
        };
        if (taken.state !== 'dispatching') {
            session.client.emitSteerIndeterminate([localId]);
            return { steered: false, error: 'Steer cancelled' };
        }
        if (this.turn !== turn || this.backend !== backend || turn.aborted) {
            await restoreQueued();
            return { steered: false, error: 'Active turn changed' };
        }
        // An approval or a question may have opened while the hub answered.
        if (this.permissionHandler?.hasPendingRequests()) {
            await restoreQueued();
            return { steered: false, error: 'Antigravity is waiting for your approval or answer; respond to it, then steer' };
        }

        const steerPrompt: PromptContent[] = await buildAgyPromptContent(
            backend,
            taken.item.message,
            taken.item.mode.imageAttachments,
            {
                sessionId: session.client.sessionId,
                onNotice: (notice) => {
                    session.sendSessionEvent({ type: 'message', message: notice });
                    this.messageBuffer.addMessage(notice, 'status');
                }
            }
        );
        if (this.turn !== turn || this.backend !== backend || turn.aborted) {
            await restoreQueued();
            return { steered: false, error: 'Active turn changed' };
        }
        if (this.permissionHandler?.hasPendingRequests()) {
            await restoreQueued();
            return { steered: false, error: 'Antigravity is waiting for your approval or answer; respond to it, then steer' };
        }

        // Anything agy writes after this verified step may be the steer.
        // If the transcript is unreadable or stale, leave the boundary unknown
        // so this steer uses the existing echo and turn-end paths.
        const steerAfterStepIndex = readFreshAgyTranscriptLatestStepIndex(this.brainDir, acpSessionId);
        const steerSignal: AgyTurn['steerSignals'][number] = {
            text: normalizeEcho(promptTextForEcho(steerPrompt)),
            echo: '',
            accept,
            transcriptText: promptTextForTranscript(steerPrompt),
            afterStepIndex: steerAfterStepIndex,
            echoed: false,
            recorded: false,
            cancelled: false
        };
        forgetEcho = () => {
            turn.steerSignals = turn.steerSignals.filter((entry) => entry !== steerSignal);
        };
        // Keep an indeterminate dispatch in `turn.steerSignals` through final
        // reconciliation so a competing identical steer cannot claim its row or
        // echo, while still letting unambiguous evidence settle this steer.
        const recordIndeterminateDispatch = () => {
            steerSignal.cancelled = true;
            if (!turn.steerSignals.includes(steerSignal)) {
                turn.steerSignals.push(steerSignal);
            }
            if (this.turn === turn) {
                this.backendLost = true;
                holdIndeterminate();
                turn.cancelledSteers.push(markIndeterminate);
                if (!turn.abandonSteers.includes(markIndeterminate)) {
                    turn.abandonSteers.push(markIndeterminate);
                }
                this.watchSteerTranscript(turn);
            } else {
                markIndeterminate();
            }
        };
        // The turn was answered meanwhile; a steer sent now would run without Auto.
        if (turn.autoReset) {
            await restoreQueued();
            return { steered: false, error: 'No active steerable turn' };
        }
        let steer: ReturnType<AcpSdkBackend['beginSoftSteerPrompt']>;
        try {
            steer = backend.beginSoftSteerPrompt(
                acpSessionId,
                steerPrompt,
                {
                    onUsage: (usage) => {
                        // Answered after its turn ended: the turn's summary is already
                        // out, and a second one would read as another turn.
                        if (this.turn !== turn) return;
                        this.forwardContextUsage(usage);
                        if (hasProcessedUsage(usage) || !hasContextFields(usage)) {
                            turn.usage = addAgyUsage(turn.usage, usage);
                            request.usage = addAgyUsage(request.usage, usage);
                        }
                    }
                }
            );
        } catch (error) {
            if (isAcpIndeterminateError(error)) {
                recordIndeterminateDispatch();
                return { steered: false, error: 'Steer outcome is being reconciled' };
            }
            // No open request to fold into (the turn just ended): keep it queued.
            logger.debug('[agy-acp] steer could not start', error);
            await restoreQueued();
            return { steered: false, error: 'Failed to steer into the active turn' };
        }
        // Register before awaiting dispatch so the turn cannot end in between.
        const settled = Promise.all([steer.dispatched, steer.completed]).then(() => {}, () => {});
        turn.steers.push(settled);
        turn.requests.push(request);
        turn.steersTaken += 1;
        steerCounted = true;
        // agy echoes a steer (user_message_chunk) when it folds it into the
        // turn, which is the moment it belongs in the transcript; the request
        // itself is only answered when the turn ends.
        turn.steerSignals.push(steerSignal);
        turn.steerAnswers.push(steer.answered.then((answer) => {
            // A cancelled or indeterminate answer arrives before late output
            // drains; mark the steer immediately so any echo during the drain
            // cannot commit it ahead of a competing identical steer.
            if (answer === 'cancelled' || answer === 'lost') {
                steerSignal.cancelled = true;
            }
            // A refused steer leaves no transcript row or echo; it stops matching
            // now, before HAPI drains output and puts it back in the queue, so
            // any buffered echo or pending transcript row waiting on it can
            // settle immediately.
            if (answer === 'refused' && !resolved && !steerSignal.cancelled) {
                forgetEcho();
                if (this.turn === turn) {
                    this.matchBufferedSteerEchoes(turn);
                    this.reconcilePendingSteerTranscriptRows(turn);
                }
            }
            if (this.turn === turn) {
                turn.answeredAt = Date.now();
                request.answeredAt = turn.answeredAt;
                this.startAutoReset(turn);
            }
        }));
        turn.abandonSteers.push(markIndeterminate);
        this.watchSteerTranscript(turn);

        try {
            await steer.dispatched;
        } catch (error) {
            if (isAcpIndeterminateError(error)) {
                recordIndeterminateDispatch();
                return { steered: false, error: 'Steer outcome is being reconciled' };
            }
            await restoreQueued();
            if (this.turn === turn) {
                this.matchBufferedSteerEchoes(turn);
                this.reconcilePendingSteerTranscriptRows(turn);
            }
            return { steered: false, error: 'Failed to steer into the active turn' };
        }

        void steer.completed.then((stopReason) => {
            // Stop answers an open steer with `cancelled`; mark it cancelled so
            // an ambiguous late echo cannot commit it ahead of a still-pending
            // identical steer, while keeping it eligible for final turn
            // transcript reconciliation. Remaining unconfirmed steers stay held
            // for Retry/Cancel.
            if (stopReason === 'cancelled') {
                steerSignal.cancelled = true;
                if (this.turn === turn) turn.cancelledSteers.push(markIndeterminate);
                else markIndeterminate();
                return;
            }
            // A later steer makes agy answer this one's request at once, before
            // agy folds it in, so an answer alone is not delivery: without an
            // echo, it counts only once the turn ends cleanly.
            if (this.turn === turn) turn.answeredSteers.push({ accept, hold: markIndeterminate });
            else accept();
        }, (error) => {
            if (isAcpIndeterminateError(error)) {
                steerSignal.cancelled = true;
                if (this.turn === turn) {
                    this.backendLost = true;
                    turn.cancelledSteers.push(markIndeterminate);
                } else {
                    markIndeterminate();
                }
                return;
            }
            // An explicit JSON-RPC error: agy never took the message.
            void restoreQueued().finally(() => {
                if (this.turn === turn) {
                    this.matchBufferedSteerEchoes(turn);
                    this.reconcilePendingSteerTranscriptRows(turn);
                }
            });
        });
        return { steered: true };
    }

    /**
     * Confirms steers from agy's transcript while they wait: agy >= 1.5.9 sends
     * no echo for a steer, so without this a steer agy already took would
     * show as waiting until the turn ends.
     */
    private hasTranscriptWaitingSteer(turn: AgyTurn): boolean {
        return turn.steerSignals.some(
            (entry) => entry.transcriptText.length > 0 && entry.afterStepIndex !== null && !entry.echoed && !entry.recorded
        );
    }

    private watchSteerTranscript(turn: AgyTurn): void {
        if (turn.steerTranscriptTimer || turn.promptAfterStepIndex === null || !this.hasTranscriptWaitingSteer(turn)) {
            return;
        }
        const timer = setInterval(() => {
            let waiting = false;
            try {
                waiting = this.turn === turn && this.confirmSteersFromTranscript(turn);
            } catch (error) {
                logger.debug('[agy-acp] steer transcript check failed', error);
            }
            if (!waiting) this.stopSteerTranscriptWatch(turn);
        }, STEER_TRANSCRIPT_POLL_MS);
        timer.unref?.();
        turn.steerTranscriptTimer = timer;
    }

    private stopSteerTranscriptWatch(turn: AgyTurn): void {
        if (!turn.steerTranscriptTimer) return;
        clearInterval(turn.steerTranscriptTimer);
        turn.steerTranscriptTimer = null;
    }

    private reconcileSteerTranscriptSafely(turn: AgyTurn): void {
        try {
            this.confirmSteersFromTranscript(turn);
        } catch (error) {
            logger.debug('[agy-acp] final steer transcript check failed', error);
        }
    }

    private eligibleTranscriptCounts(turn: AgyTurn, stepIndex: number): Map<string, number> {
        const counts = new Map<string, number>();
        for (const entry of turn.steerSignals) {
            if (entry.recorded || !entry.transcriptText) continue;
            if (entry.afterStepIndex !== null && entry.afterStepIndex >= stepIndex) continue;
            counts.set(entry.transcriptText, (counts.get(entry.transcriptText) ?? 0) + 1);
        }
        return counts;
    }

    /**
     * Attributes pending transcript rows to steer reservations only when the
     * partitioning and ownership across eligible sends are unambiguous.
     */
    private reconcilePendingSteerTranscriptRows(turn: AgyTurn): void {
        if (turn.pendingSteerTranscriptRows.length === 0) return;

        for (;;) {
            // Re-evaluate rows that did not yet have a unique partition.
            const kept: typeof turn.pendingSteerTranscriptRows = [];
            for (const row of turn.pendingSteerTranscriptRows) {
                if (row.demands === null) {
                    const partition = partitionTranscriptRequest(
                        row.rawText,
                        this.eligibleTranscriptCounts(turn, row.stepIndex)
                    );
                    if (partition.kind === 'none') continue;
                    if (partition.kind === 'unique') {
                        row.demands = partition.counts;
                    }
                }
                if (row.demands === null || row.demands.size > 0) {
                    kept.push(row);
                }
            }
            turn.pendingSteerTranscriptRows = kept;

            // Group uniquely partitioned demands by steer text.
            const demandsByText = new Map<string, Array<{ row: (typeof kept)[number]; stepIndex: number; count: number }>>();
            for (const row of turn.pendingSteerTranscriptRows) {
                if (!row.demands) continue;
                for (const [text, count] of row.demands) {
                    if (count <= 0) continue;
                    let list = demandsByText.get(text);
                    if (!list) {
                        list = [];
                        demandsByText.set(text, list);
                    }
                    list.push({ row, stepIndex: row.stepIndex, count });
                }
            }

            let progressed = false;
            for (const [text, entries] of demandsByText) {
                entries.sort((a, b) => a.stepIndex - b.stepIndex);
                const cutoffs = [...new Set(entries.map((item) => item.stepIndex))];
                for (const cutoff of cutoffs) {
                    const prefixItems = entries.filter((item) => item.stepIndex <= cutoff);
                    const demandSteps: number[] = [];
                    for (const item of prefixItems) {
                        for (let i = 0; i < item.count; i += 1) {
                            demandSteps.push(item.stepIndex);
                        }
                    }
                    const eligible = turn.steerSignals.filter(
                        (entry) => !entry.recorded
                            && entry.transcriptText === text
                            && (entry.afterStepIndex === null || entry.afterStepIndex < cutoff)
                    );
                    if (eligible.length === 0 || eligible.length !== demandSteps.length) continue;
                    // Unknown dispatch boundary: cannot prove the row came after dispatch.
                    if (eligible.some((entry) => entry.afterStepIndex === null)) continue;

                    const sortedEligible = [...eligible].sort(
                        (a, b) => (a.afterStepIndex as number) - (b.afterStepIndex as number)
                    );
                    const matchesOrder = sortedEligible.every(
                        (entry, idx) => (entry.afterStepIndex as number) < demandSteps[idx]!
                    );
                    if (!matchesOrder) continue;

                    for (const item of prefixItems) {
                        item.row.demands?.delete(text);
                    }
                    for (const entry of sortedEligible) {
                        entry.recorded = true;
                        entry.accept();
                        this.settleSteerSignal(turn, entry);
                    }
                    progressed = true;
                    break;
                }
                if (progressed) break;
            }

            turn.pendingSteerTranscriptRows = turn.pendingSteerTranscriptRows.filter(
                (row) => row.demands === null || row.demands.size > 0
            );
            if (!progressed) break;
        }
    }

    private priorTurnUnseenTextCounts(stepIndex: number, allowUnknownBoundary: boolean): Map<string, number> {
        const counts = new Map<string, number>();
        for (const entry of this.priorTurnUnseenEntries) {
            if (entry.text === null) continue;
            if (entry.afterStepIndex === null) {
                if (!allowUnknownBoundary) continue;
            } else if (entry.afterStepIndex >= stepIndex) {
                continue;
            }
            counts.set(entry.text, (counts.get(entry.text) ?? 0) + 1);
        }
        return counts;
    }

    private hasPriorTurnUnseenUnknown(stepIndex: number, allowUnknownBoundary: boolean): boolean {
        return this.priorTurnUnseenEntries.some((entry) =>
            entry.text === null
            && (entry.afterStepIndex === null ? allowUnknownBoundary : entry.afterStepIndex < stepIndex)
        );
    }

    private consumePriorTurnUnseenUnknown(stepIndex: number, allowUnknownBoundary: boolean): boolean {
        let bestIdx = -1;
        let bestBoundary = Number.POSITIVE_INFINITY;
        for (let i = 0; i < this.priorTurnUnseenEntries.length; i += 1) {
            const entry = this.priorTurnUnseenEntries[i]!;
            if (entry.text !== null) continue;
            if (entry.afterStepIndex === null) {
                if (!allowUnknownBoundary) continue;
                if (bestIdx === -1) bestIdx = i;
            } else if (entry.afterStepIndex < stepIndex && entry.afterStepIndex < bestBoundary) {
                bestBoundary = entry.afterStepIndex;
                bestIdx = i;
            }
        }
        if (bestIdx < 0) return false;
        this.priorTurnUnseenEntries.splice(bestIdx, 1);
        return true;
    }

    private consumePriorTurnUnseenRow(
        request: string,
        stepIndex: number,
        allowUnknownBoundary: boolean
    ): boolean {
        // Always include unknown-boundary entries as competing explanations so
        // pre-turn scans never spend bounded entries on a row that could belong
        // to an unreadable-turn input (e.g. `alpha\n\nbeta` vs `alpha` + `beta`).
        const allCounts = this.priorTurnUnseenTextCounts(stepIndex, true);
        if (allCounts.size === 0) return false;
        const partition = partitionTranscriptRequest(request, allCounts);
        if (partition.kind === 'none') return false;
        if (partition.kind === 'ambiguous') {
            return allowUnknownBoundary;
        }
        if (!allowUnknownBoundary) {
            const boundedCounts = this.priorTurnUnseenTextCounts(stepIndex, false);
            for (const [text, used] of partition.counts) {
                if ((boundedCounts.get(text) ?? 0) < used) {
                    return false;
                }
            }
        }
        for (const [text, used] of partition.counts) {
            for (let k = 0; k < used; k += 1) {
                let bestIdx = -1;
                let bestBoundary = Number.NEGATIVE_INFINITY;
                for (let i = 0; i < this.priorTurnUnseenEntries.length; i += 1) {
                    const entry = this.priorTurnUnseenEntries[i]!;
                    if (entry.text !== text) continue;
                    if (entry.afterStepIndex === null) {
                        if (!allowUnknownBoundary) continue;
                        if (bestIdx === -1) bestIdx = i;
                    } else if (entry.afterStepIndex < stepIndex && entry.afterStepIndex > bestBoundary) {
                        bestBoundary = entry.afterStepIndex;
                        bestIdx = i;
                    }
                }
                if (bestIdx >= 0) {
                    this.priorTurnUnseenEntries.splice(bestIdx, 1);
                }
            }
        }
        return true;
    }

    private couldAnySteerOwnStep(turn: AgyTurn, stepIndex: number): boolean {
        return turn.steerSignals.some(
            (entry) => entry.afterStepIndex === null || entry.afterStepIndex < stepIndex
        );
    }

    private couldAnyImageSteerOwnStep(turn: AgyTurn, stepIndex: number): boolean {
        return turn.steerSignals.some(
            (entry) => entry.transcriptText.length === 0
                && (entry.afterStepIndex === null || entry.afterStepIndex < stepIndex)
        );
    }

    private clearPriorTurnUnseenState(): void {
        this.priorTurnUnseenEntries = [];
        this.priorTurnTruncatedStepIndices.clear();
        this.priorTurnIngestedStepIndices.clear();
    }

    private reconcilePriorUnseenBeforeTurn(acpSessionId: string, freshBoundary: number | null): void {
        if (freshBoundary === null) return;
        if (this.priorTurnUnseenEntries.length === 0) {
            this.clearPriorTurnUnseenState();
            this.lastUnseenScanStepIndex = Math.max(this.lastUnseenScanStepIndex, freshBoundary);
            return;
        }
        // Only entries with a verified pre-dispatch boundary below `freshBoundary`
        // can be reconciled against pre-turn steps: entries whose boundary was
        // unknown (e.g. transcript read failure) must NOT be spent on historical
        // rows after recovery.
        const hasBoundedPrior = this.priorTurnUnseenEntries.some(
            (entry) => entry.afterStepIndex !== null && entry.afterStepIndex < freshBoundary
        );
        if (!hasBoundedPrior) {
            this.priorTurnTruncatedStepIndices.clear();
            this.lastUnseenScanStepIndex = Math.max(this.lastUnseenScanStepIndex, freshBoundary);
            for (const stepIndex of this.priorTurnIngestedStepIndices) {
                if (stepIndex <= this.lastUnseenScanStepIndex) {
                    this.priorTurnIngestedStepIndices.delete(stepIndex);
                }
            }
            return;
        }
        // Re-check any unresolved truncated prior steps alongside steps newly
        // covered up to `freshBoundary`, without re-consuming rows already
        // attributed in an earlier turn.
        let scanAfter = this.lastUnseenScanStepIndex;
        for (const stepIndex of this.priorTurnTruncatedStepIndices) {
            if (stepIndex <= freshBoundary && stepIndex - 1 < scanAfter) {
                scanAfter = stepIndex - 1;
            }
        }
        if (scanAfter >= freshBoundary) return;

        const read = readFreshAgyTranscriptStepsAfter(this.brainDir, acpSessionId, scanAfter);
        if (!read.ok) return;
        for (const step of [...read.steps].sort((a, b) => a.step_index - b.step_index)) {
            if (step.step_index > freshBoundary) continue;
            const isTrackedTruncated = this.priorTurnTruncatedStepIndices.has(step.step_index);
            if (!isTrackedTruncated && step.step_index <= this.lastUnseenScanStepIndex) continue;
            if (!isTrackedTruncated && this.priorTurnIngestedStepIndices.has(step.step_index)) continue;
            if (step.type !== 'USER_INPUT' || step.source !== 'USER_EXPLICIT') {
                this.priorTurnTruncatedStepIndices.delete(step.step_index);
                continue;
            }
            if (isTruncatedUserInputContent(step)) {
                const couldMatchBoundedEntry = this.priorTurnUnseenEntries.some(
                    (entry) => entry.afterStepIndex !== null && entry.afterStepIndex < step.step_index
                );
                if (couldMatchBoundedEntry) {
                    this.priorTurnTruncatedStepIndices.add(step.step_index);
                } else {
                    this.priorTurnTruncatedStepIndices.delete(step.step_index);
                }
                continue;
            }
            this.priorTurnTruncatedStepIndices.delete(step.step_index);
            const parsed = parseAgyUserRequest(step.content);
            if (parsed.kind === 'invalid') continue;
            if (parsed.kind === 'empty') {
                this.consumePriorTurnUnseenUnknown(step.step_index, false);
                continue;
            }
            this.consumePriorTurnUnseenRow(parsed.text, step.step_index, false);
        }
        this.lastUnseenScanStepIndex = Math.max(this.lastUnseenScanStepIndex, freshBoundary);
        for (const stepIndex of this.priorTurnIngestedStepIndices) {
            if (stepIndex <= this.lastUnseenScanStepIndex) {
                this.priorTurnIngestedStepIndices.delete(stepIndex);
            }
        }
        if (this.priorTurnUnseenEntries.length === 0) {
            this.clearPriorTurnUnseenState();
        }
    }

    private recordUnseenTurnUserRowsSafely(turn: AgyTurn): void {
        try {
            this.recordUnseenTurnUserRows(turn);
        } catch (error) {
            logger.debug('[agy-acp] unseen user-row bookkeeping failed', error);
        }
    }

    /**
     * Records any user rows from a finishing turn that have not yet appeared in
     * transcript.jsonl so a late flush into the next turn cannot spoof the next
     * turn's prompt boundary or confirm a pending steer.
     */
    private recordUnseenTurnUserRows(turn: AgyTurn): void {
        const acpSessionId = this.acpSessionId;
        if (acpSessionId && turn.promptAfterStepIndex !== null) {
            this.reconcilePriorUnseenBeforeTurn(acpSessionId, turn.promptAfterStepIndex);
        }
        if (turn.sentAt !== null && turn.promptStepIndex === null && acpSessionId && turn.promptAfterStepIndex !== null) {
            const read = readFreshAgyTranscriptStepsAfter(
                this.brainDir,
                acpSessionId,
                Math.max(turn.promptAfterStepIndex, turn.steerTranscriptCursor)
            );
            if (read.ok) {
                let blockedByInTurnTruncated = false;
                for (const step of [...read.steps].sort((a, b) => a.step_index - b.step_index)) {
                    if (step.type !== 'USER_INPUT' || step.source !== 'USER_EXPLICIT') continue;
                    const blocked = blockedByInTurnTruncated || this.priorTurnTruncatedStepIndices.size > 0;
                    if (isTruncatedUserInputContent(step)) {
                        if (
                            !blocked
                            && this.priorTurnUnseenEntries.length === 0
                            && !this.couldAnySteerOwnStep(turn, step.step_index)
                        ) {
                            turn.promptStepIndex = step.step_index;
                            this.clearPriorTurnUnseenState();
                            turn.steerTranscriptCursor = Math.max(turn.steerTranscriptCursor, step.step_index);
                            break;
                        }
                        blockedByInTurnTruncated = true;
                        continue;
                    }
                    const parsed = parseAgyUserRequest(step.content);
                    if (parsed.kind === 'invalid') continue;
                    if (blocked) {
                        if (
                            parsed.kind === 'text'
                            && turn.promptTranscriptText.length > 0
                            && parsed.text === turn.promptTranscriptText
                            && partitionTranscriptRequest(
                                parsed.text,
                                this.priorTurnUnseenTextCounts(step.step_index, true)
                            ).kind === 'none'
                        ) {
                            turn.promptStepIndex = step.step_index;
                            this.clearPriorTurnUnseenState();
                            turn.steerTranscriptCursor = Math.max(turn.steerTranscriptCursor, step.step_index);
                            break;
                        }
                        if (
                            !blockedByInTurnTruncated
                            && parsed.kind === 'empty'
                            && !this.hasPriorTurnUnseenUnknown(step.step_index, true)
                            && turn.promptTranscriptText.length === 0
                            && !this.couldAnyImageSteerOwnStep(turn, step.step_index)
                        ) {
                            turn.promptStepIndex = step.step_index;
                            this.clearPriorTurnUnseenState();
                            turn.steerTranscriptCursor = Math.max(turn.steerTranscriptCursor, step.step_index);
                            break;
                        }
                        continue;
                    }
                    if (parsed.kind === 'empty') {
                        if (this.consumePriorTurnUnseenUnknown(step.step_index, true)) {
                            if (
                                turn.ambiguousPromptStepIndex === null
                                && turn.promptTranscriptText.length === 0
                                && !this.couldAnyImageSteerOwnStep(turn, step.step_index)
                            ) {
                                turn.ambiguousPromptStepIndex = step.step_index;
                            }
                            turn.steerTranscriptCursor = Math.max(turn.steerTranscriptCursor, step.step_index);
                            continue;
                        }
                        if (
                            turn.promptTranscriptText.length === 0
                            && !this.couldAnyImageSteerOwnStep(turn, step.step_index)
                        ) {
                            turn.promptStepIndex = step.step_index;
                            turn.ambiguousPromptStepIndex = null;
                            this.clearPriorTurnUnseenState();
                            turn.steerTranscriptCursor = Math.max(turn.steerTranscriptCursor, step.step_index);
                            break;
                        }
                        continue;
                    }
                    if (this.consumePriorTurnUnseenRow(parsed.text, step.step_index, true)) {
                        if (
                            turn.ambiguousPromptStepIndex === null
                            && turn.promptTranscriptText.length > 0
                            && parsed.text === turn.promptTranscriptText
                        ) {
                            turn.ambiguousPromptStepIndex = step.step_index;
                        }
                        turn.steerTranscriptCursor = Math.max(turn.steerTranscriptCursor, step.step_index);
                        continue;
                    }
                    if (
                        (turn.promptTranscriptText.length > 0 && parsed.text === turn.promptTranscriptText)
                        || (
                            turn.promptTranscriptText.length === 0
                            && this.priorTurnUnseenEntries.length === 0
                            && !this.couldAnySteerOwnStep(turn, step.step_index)
                        )
                    ) {
                        turn.promptStepIndex = step.step_index;
                        turn.ambiguousPromptStepIndex = null;
                        this.clearPriorTurnUnseenState();
                        turn.steerTranscriptCursor = Math.max(turn.steerTranscriptCursor, step.step_index);
                        break;
                    }
                }
            }
        }
        // Retain at most one unresolved prompt entry when `promptStepIndex` was
        // not established: if an observed row already decremented a matching
        // prior-turn entry (1 -> 0) and became `ambiguousPromptStepIndex`,
        // re-recording this prompt keeps the residual count bounded at 1 so a
        // genuine late flush (prior steer at step N, this prompt late in the
        // next turn) still cannot falsely confirm a dropped same-text steer,
        // while any distinct steer or prompt resolves the ambiguity immediately.
        if (turn.sentAt !== null && !turn.promptRefused && turn.promptStepIndex === null) {
            this.priorTurnUnseenEntries.push({
                text: turn.promptTranscriptText || null,
                afterStepIndex: turn.promptAfterStepIndex
            });
        }
        if (
            turn.promptStepIndex !== null
            && acpSessionId
            && turn.steerSignals.some((entry) => !entry.recorded && !entry.transcriptText)
        ) {
            const read = readFreshAgyTranscriptStepsAfter(
                this.brainDir,
                acpSessionId,
                Math.max(turn.promptStepIndex, turn.steerTranscriptCursor)
            );
            if (read.ok) {
                let blockedByTruncated = false;
                for (const step of [...read.steps].sort((a, b) => a.step_index - b.step_index)) {
                    if (step.step_index <= turn.promptStepIndex) continue;
                    if (step.type !== 'USER_INPUT' || step.source !== 'USER_EXPLICIT') {
                        if (!blockedByTruncated) {
                            turn.steerTranscriptCursor = Math.max(turn.steerTranscriptCursor, step.step_index);
                        }
                        continue;
                    }
                    if (turn.ingestedUserStepIndices.has(step.step_index)) {
                        if (!blockedByTruncated) {
                            turn.steerTranscriptCursor = Math.max(turn.steerTranscriptCursor, step.step_index);
                        }
                        continue;
                    }
                    if (isTruncatedUserInputContent(step)) {
                        blockedByTruncated = true;
                        continue;
                    }
                    const parsed = parseAgyUserRequest(step.content);
                    if (parsed.kind === 'empty') {
                        turn.observedPostPromptEmptyStepIndices.push(step.step_index);
                        turn.ingestedUserStepIndices.add(step.step_index);
                        if (!blockedByTruncated) {
                            turn.steerTranscriptCursor = Math.max(turn.steerTranscriptCursor, step.step_index);
                        }
                    }
                }
            }
        }
        const unrecordedImageSteers = turn.steerSignals
            .filter((entry) => !entry.recorded && !entry.transcriptText)
            .sort((a, b) => (b.afterStepIndex ?? Number.NEGATIVE_INFINITY) - (a.afterStepIndex ?? Number.NEGATIVE_INFINITY));
        const observedEmptySteps = [...new Set(turn.observedPostPromptEmptyStepIndices)].sort((a, b) => a - b);
        const matchedImageSteers = new Set<AgyTurn['steerSignals'][number]>();
        for (const stepIndex of observedEmptySteps) {
            const owner = unrecordedImageSteers.find(
                (entry) => !matchedImageSteers.has(entry)
                    && (entry.afterStepIndex === null || entry.afterStepIndex < stepIndex)
            );
            if (owner) matchedImageSteers.add(owner);
        }
        // Account for uniquely partitioned post-prompt text rows already
        // observed in this turn (e.g. 1 row observed for 2 identical steers)
        // so the next turn reserves only the remaining unseen sends rather
        // than double-counting the observed row past `lastUnseenScanStepIndex`.
        const unrecordedTextSteers = turn.steerSignals
            .filter((entry) => !entry.recorded && entry.transcriptText.length > 0)
            .sort((a, b) => (b.afterStepIndex ?? Number.NEGATIVE_INFINITY) - (a.afterStepIndex ?? Number.NEGATIVE_INFINITY));
        const matchedTextSteers = new Set<AgyTurn['steerSignals'][number]>();
        const observedTextDemands = new Map<string, number[]>();
        const accountedPendingSteps = new Set<number>();
        for (const row of turn.pendingSteerTranscriptRows) {
            if (!row.demands) continue;
            accountedPendingSteps.add(row.stepIndex);
            for (const [text, count] of row.demands) {
                if (count <= 0) continue;
                let steps = observedTextDemands.get(text);
                if (!steps) {
                    steps = [];
                    observedTextDemands.set(text, steps);
                }
                for (let k = 0; k < count; k += 1) {
                    steps.push(row.stepIndex);
                }
            }
        }
        for (const [text, steps] of observedTextDemands) {
            steps.sort((a, b) => a - b);
            for (const stepIndex of steps) {
                const owner = unrecordedTextSteers.find(
                    (entry) => entry.transcriptText === text
                        && !matchedTextSteers.has(entry)
                        && (entry.afterStepIndex === null || entry.afterStepIndex < stepIndex)
                );
                if (owner) matchedTextSteers.add(owner);
            }
        }
        for (const entry of turn.steerSignals) {
            if (entry.recorded) continue;
            if (entry.transcriptText) {
                if (!matchedTextSteers.has(entry)) {
                    this.priorTurnUnseenEntries.push({
                        text: entry.transcriptText,
                        afterStepIndex: entry.afterStepIndex
                    });
                }
            } else if (!matchedImageSteers.has(entry)) {
                this.priorTurnUnseenEntries.push({
                    text: null,
                    afterStepIndex: entry.afterStepIndex
                });
            }
        }
        this.lastUnseenScanStepIndex = Math.max(
            this.lastUnseenScanStepIndex,
            turn.promptAfterStepIndex ?? -1,
            turn.steerTranscriptCursor
        );
        const unaccountedPendingSteps = new Set(
            turn.pendingSteerTranscriptRows
                .filter((row) => !accountedPendingSteps.has(row.stepIndex))
                .map((row) => row.stepIndex)
        );
        for (const stepIndex of turn.ingestedUserStepIndices) {
            if (stepIndex > this.lastUnseenScanStepIndex && !unaccountedPendingSteps.has(stepIndex)) {
                this.priorTurnIngestedStepIndices.add(stepIndex);
            }
        }
    }

    /** Returns whether steers are still waiting for their transcript step. */
    private confirmSteersFromTranscript(turn: AgyTurn): boolean {
        const acpSessionId = this.acpSessionId;
        const promptAfter = turn.promptAfterStepIndex;
        if (!acpSessionId || promptAfter === null) return false;
        const hasAnyUnrecorded = turn.steerSignals.some((entry) => entry.transcriptText.length > 0 && !entry.recorded);
        if (!hasAnyUnrecorded && turn.pendingSteerTranscriptRows.length === 0) return false;

        if (turn.promptStepIndex === null) {
            this.reconcilePriorUnseenBeforeTurn(acpSessionId, promptAfter);
        }

        const read = readFreshAgyTranscriptStepsAfter(
            this.brainDir,
            acpSessionId,
            Math.max(promptAfter, turn.steerTranscriptCursor)
        );
        if (!read.ok) {
            this.reconcilePendingSteerTranscriptRows(turn);
            return this.hasTranscriptWaitingSteer(turn);
        }

        const steps = [...read.steps].sort((a, b) => a.step_index - b.step_index);
        let blockedByInTurnTruncatedStep = false;
        const isBlocked = () => blockedByInTurnTruncatedStep
            || (turn.promptStepIndex === null && this.priorTurnTruncatedStepIndices.size > 0);
        for (const step of steps) {
            if (step.type !== 'USER_INPUT' || step.source !== 'USER_EXPLICIT') {
                if (!isBlocked()) {
                    turn.steerTranscriptCursor = Math.max(turn.steerTranscriptCursor, step.step_index);
                }
                continue;
            }
            if (turn.promptStepIndex !== null && step.step_index <= turn.promptStepIndex) {
                // Any row at or before this turn's verified prompt belongs to the
                // prompt or an earlier turn (including deferred truncated rows
                // whose full content arrives later) and must never confirm a steer.
                turn.ingestedUserStepIndices.add(step.step_index);
                if (!isBlocked()) {
                    turn.steerTranscriptCursor = Math.max(turn.steerTranscriptCursor, step.step_index);
                }
                continue;
            }
            if (turn.ingestedUserStepIndices.has(step.step_index)) {
                if (!isBlocked()) {
                    turn.steerTranscriptCursor = Math.max(turn.steerTranscriptCursor, step.step_index);
                }
                continue;
            }
            if (isTruncatedUserInputContent(step)) {
                const couldOwnPendingSteer = turn.steerSignals.some(
                    (entry) => !entry.recorded
                        && entry.transcriptText.length > 0
                        && (entry.afterStepIndex === null || entry.afterStepIndex < step.step_index)
                );
                if (!couldOwnPendingSteer) {
                    if (turn.promptStepIndex !== null) {
                        // Prompt boundary is already established and verified dispatch
                        // boundaries rule out every pending steer for this step.
                        turn.ingestedUserStepIndices.add(step.step_index);
                        if (!blockedByInTurnTruncatedStep) {
                            turn.steerTranscriptCursor = Math.max(turn.steerTranscriptCursor, step.step_index);
                        }
                        continue;
                    }
                    // When no earlier turn left an unseen user row and no earlier
                    // step is pending, this truncated step is provably this turn's
                    // own prompt row, so later complete steer rows can settle.
                    if (
                        !isBlocked()
                        && this.priorTurnUnseenEntries.length === 0
                        && !this.couldAnySteerOwnStep(turn, step.step_index)
                    ) {
                        turn.promptStepIndex = step.step_index;
                        this.clearPriorTurnUnseenState();
                        turn.ingestedUserStepIndices.add(step.step_index);
                        turn.steerTranscriptCursor = Math.max(turn.steerTranscriptCursor, step.step_index);
                        continue;
                    }
                    // Otherwise this truncated row could still establish the prompt
                    // boundary once transcript_full.jsonl supplies its full content:
                    // keep it eligible instead of ingesting and skipping past it.
                    blockedByInTurnTruncatedStep = true;
                    continue;
                }
                // Keep retrying this truncated step without advancing the
                // contiguous cursor past it, while still allowing later
                // complete rows to be inspected.
                blockedByInTurnTruncatedStep = true;
                continue;
            }

            const parsed = parseAgyUserRequest(step.content);
            if (turn.promptStepIndex === null) {
                if (isBlocked()) {
                    // An earlier truncated step (from a prior turn or earlier in
                    // this turn) may turn out to explain a prior-turn row or be
                    // this turn's prompt. Only let a non-ambiguous verified prompt
                    // advance the boundary here; leave other rows uningested until
                    // the earlier truncated step resolves.
                    if (
                        parsed.kind === 'text'
                        && turn.promptTranscriptText.length > 0
                        && parsed.text === turn.promptTranscriptText
                        && partitionTranscriptRequest(
                            parsed.text,
                            this.priorTurnUnseenTextCounts(step.step_index, true)
                        ).kind === 'none'
                    ) {
                        turn.promptStepIndex = step.step_index;
                        this.clearPriorTurnUnseenState();
                        turn.ingestedUserStepIndices.add(step.step_index);
                        blockedByInTurnTruncatedStep = false;
                        turn.steerTranscriptCursor = Math.max(turn.steerTranscriptCursor, step.step_index);
                    } else if (
                        !blockedByInTurnTruncatedStep
                        && parsed.kind === 'empty'
                        && !this.hasPriorTurnUnseenUnknown(step.step_index, true)
                        && turn.promptTranscriptText.length === 0
                        && !this.couldAnyImageSteerOwnStep(turn, step.step_index)
                    ) {
                        turn.promptStepIndex = step.step_index;
                        this.clearPriorTurnUnseenState();
                        turn.ingestedUserStepIndices.add(step.step_index);
                        turn.steerTranscriptCursor = Math.max(turn.steerTranscriptCursor, step.step_index);
                    }
                    continue;
                }

                turn.ingestedUserStepIndices.add(step.step_index);
                turn.steerTranscriptCursor = Math.max(turn.steerTranscriptCursor, step.step_index);
                if (parsed.kind === 'invalid') {
                    continue;
                }
                if (parsed.kind === 'empty') {
                    if (this.consumePriorTurnUnseenUnknown(step.step_index, true)) {
                        if (
                            turn.ambiguousPromptStepIndex === null
                            && turn.promptTranscriptText.length === 0
                            && !this.couldAnyImageSteerOwnStep(turn, step.step_index)
                        ) {
                            turn.ambiguousPromptStepIndex = step.step_index;
                        }
                    } else if (
                        turn.promptTranscriptText.length === 0
                        && !this.couldAnyImageSteerOwnStep(turn, step.step_index)
                    ) {
                        // Only prior image/unknown rows (not non-empty text rows in
                        // priorTurnUnseenEntries) can produce an empty row.
                        turn.promptStepIndex = step.step_index;
                        turn.ambiguousPromptStepIndex = null;
                        this.clearPriorTurnUnseenState();
                    }
                    continue;
                }
                // Establish that subsequent rows belong to this turn by seeing
                // this turn's own prompt row first. A row that matches both an
                // unresolved prior-turn row and this turn's prompt stays
                // eligible as `ambiguousPromptStepIndex` until a second prompt
                // row or unambiguous current-turn steer evidence resolves it.
                if (this.consumePriorTurnUnseenRow(parsed.text, step.step_index, true)) {
                    if (
                        turn.ambiguousPromptStepIndex === null
                        && turn.promptTranscriptText.length > 0
                        && parsed.text === turn.promptTranscriptText
                    ) {
                        turn.ambiguousPromptStepIndex = step.step_index;
                    }
                    continue;
                }
                if (
                    (turn.promptTranscriptText.length > 0 && parsed.text === turn.promptTranscriptText)
                    || (
                        turn.promptTranscriptText.length === 0
                        && this.priorTurnUnseenEntries.length === 0
                        && !this.couldAnySteerOwnStep(turn, step.step_index)
                    )
                ) {
                    turn.promptStepIndex = step.step_index;
                    turn.ambiguousPromptStepIndex = null;
                    this.clearPriorTurnUnseenState();
                    continue;
                }
                if (
                    turn.ambiguousPromptStepIndex !== null
                    && !this.hasPriorTurnUnseenUnknown(step.step_index, true)
                    && partitionTranscriptRequest(
                        parsed.text,
                        this.eligibleTranscriptCounts(turn, step.step_index)
                    ).kind !== 'none'
                ) {
                    // This row cannot belong to an unresolved prior turn or be
                    // this turn's prompt, yet it matches an eligible current-turn
                    // steer: the earlier ambiguous row was this turn's prompt.
                    turn.promptStepIndex = turn.ambiguousPromptStepIndex;
                    turn.ambiguousPromptStepIndex = null;
                    this.clearPriorTurnUnseenState();
                    turn.pendingSteerTranscriptRows.push({
                        stepIndex: step.step_index,
                        rawText: parsed.text,
                        demands: null
                    });
                }
                continue;
            }

            turn.ingestedUserStepIndices.add(step.step_index);
            if (!blockedByInTurnTruncatedStep) {
                turn.steerTranscriptCursor = Math.max(turn.steerTranscriptCursor, step.step_index);
            }
            if (step.step_index <= turn.promptStepIndex) {
                continue;
            }
            if (parsed.kind === 'empty') {
                turn.observedPostPromptEmptyStepIndices.push(step.step_index);
                continue;
            }
            if (parsed.kind !== 'text') {
                continue;
            }
            turn.pendingSteerTranscriptRows.push({
                stepIndex: step.step_index,
                rawText: parsed.text,
                demands: null
            });
        }
        this.reconcilePendingSteerTranscriptRows(turn);
        return this.hasTranscriptWaitingSteer(turn);
    }

    private handleUserEcho(text: string): void {
        const turn = this.turn;
        if (!turn) return;
        turn.acknowledge();
        // Text that does not continue the prompt (a stray echo, or agy
        // skipping the prompt's echo) is checked against the steers, and the
        // prompt's own echo is still recognized when it comes.
        const prompt = turn.promptEcho;
        if (!prompt.done) {
            const echoed = normalizeEcho(`${prompt.echo} ${text}`);
            if (echoed && prompt.text.startsWith(echoed)) {
                prompt.echo = echoed;
                prompt.done = echoed === prompt.text;
                return;
            }
        }
        // An echo may arrive in several chunks, so each steer matches on the
        // text echoed since it was sent, and the longest match wins when one
        // steer's text contains another's. One chunk may echo several steers,
        // so a match only uses up its own text.
        const unechoed = turn.steerSignals.filter((entry) => !entry.echoed);
        const windowSize = unechoed.reduce((size, entry) => Math.max(size, entry.text.length), ECHO_BUFFER_LIMIT);
        for (const entry of unechoed) {
            entry.echo = normalizeEcho(`${entry.echo} ${text}`).slice(-windowSize);
        }
        this.matchBufferedSteerEchoes(turn);
    }

    /** Matches buffered steer echoes without appending new text (re-run on refusal). */
    private matchBufferedSteerEchoes(turn: AgyTurn): void {
        const unechoed = () => turn.steerSignals.filter((entry) => !entry.echoed);
        const countNonOverlapping = (haystack: string, needle: string): number => {
            let count = 0;
            let pos = 0;
            for (;;) {
                const found = haystack.indexOf(needle, pos);
                if (found === -1) return count;
                count += 1;
                pos = found + needle.length;
            }
        };
        for (;;) {
            const pending = unechoed();
            const match = pending
                .filter((entry) => {
                    if (!entry.text || !entry.echo.includes(entry.text)) return false;
                    // When a cancelled/indeterminate steer shares the same echo text
                    // with another pending steer and fewer echoes have arrived than
                    // competing steers, ownership is ambiguous: defer echo-based
                    // commits so we do not commit a dropped steer instead of the
                    // one agy actually took (transcript reconciliation still sees both).
                    const competing = pending.filter(
                        (other) => other.text === entry.text && other.echo.includes(entry.text)
                    );
                    if (competing.length > 1 && (turn.aborted || competing.some((other) => other.cancelled))) {
                        const echoedCount = Math.min(
                            ...competing.map((other) => countNonOverlapping(other.echo, entry.text))
                        );
                        if (echoedCount < competing.length) return false;
                    }
                    // If every echoed occurrence of this steer could still be part
                    // of a longer pending steer (including a coalesced or partial
                    // image caption), wait until that longer steer's remaining
                    // text or image token is ruled out.
                    let from = 0;
                    for (;;) {
                        const pos = entry.echo.indexOf(entry.text, from);
                        if (pos === -1) return false;
                        const tailLen = entry.echo.length - pos;
                        const isAmbiguousWithLongerSteer = pending.some((other) => {
                            if (other === entry || other.text.length <= entry.text.length) return false;
                            let otherFrom = 0;
                            for (;;) {
                                const otherPos = other.text.indexOf(entry.text, otherFrom);
                                if (otherPos === -1) return false;
                                const prefixLen = otherPos + tailLen;
                                if (prefixLen <= other.text.length) {
                                    const otherPrefix = other.text.slice(0, prefixLen);
                                    if (entry.echo.endsWith(otherPrefix) && other.echo.endsWith(otherPrefix)) {
                                        return true;
                                    }
                                }
                                otherFrom = otherPos + 1;
                            }
                        });
                        if (!isAmbiguousWithLongerSteer) return true;
                        from = pos + 1;
                    }
                })
                .sort((a, b) => b.text.length - a.text.length)[0];
            if (!match) return;
            for (const entry of pending) {
                if (entry !== match) entry.echo = normalizeEcho(entry.echo.replace(match.text, ' '));
            }
            match.echoed = true;
            match.accept();
            this.settleSteerSignal(turn, match);
        }
    }

    /** Drops a steer once both its echo and transcript row are accounted for. */
    private settleSteerSignal(turn: AgyTurn, entry: AgyTurn['steerSignals'][number]): void {
        if (entry.echoed && entry.recorded) {
            turn.steerSignals = turn.steerSignals.filter((other) => other !== entry);
        }
    }

    private emitDeferredLiveCommandCall(
        turn: AgyTurn,
        callMessage: Extract<AgentMessage, { type: 'tool_call' }>
    ): void {
        turn.generation.observe(callMessage);
        this.trackOpenCommand(turn, callMessage, true);
        this.forwardAgentMessage(this.showQuestionCard(callMessage));
    }

    private flushDeferredLiveCommandCalls(turn: AgyTurn, allowSettledReplaySuppression = false): void {
        if (turn.deferredLiveCommandCalls.size > 0) {
            const pending = [...turn.deferredLiveCommandCalls.values()];
            turn.deferredLiveCommandCalls.clear();
            for (const callMessage of pending) {
                this.emitDeferredLiveCommandCall(turn, callMessage);
            }
        }
        this.reconcileRetainedAmbiguousCompletions(turn, allowSettledReplaySuppression);
    }

    private reconcileRetainedAmbiguousCompletions(
        turn: AgyTurn | null,
        allowSettledReplaySuppression = false
    ): void {
        const acpSessionId = this.acpSessionId;
        if (!acpSessionId || this.retainedAmbiguousCompletions.length === 0) return;

        let progressed = true;
        while (progressed && this.retainedAmbiguousCompletions.length > 0) {
            progressed = false;
            for (let idx = 0; idx < this.retainedAmbiguousCompletions.length; idx += 1) {
                const item = this.retainedAmbiguousCompletions[idx]!;
                if (allowSettledReplaySuppression && turn && item.turnEndedAt === undefined) {
                    item.turnEndedAt = Date.now();
                    item.streamedTexts = new Set(turn.streamedTextCounts.keys());
                }
                const match = inspectSyntheticBackgroundCommandMatch(
                    this.brainDir,
                    acpSessionId,
                    [...this.backgroundCommands, ...this.settledSyntheticCommands],
                    item.turnStartStepIndex,
                    {
                        liveCallId: item.resultMessage.id,
                        nativeArgs: item.nativeArgs,
                        resultOutput: item.resultMessage.output,
                        resultStatus: item.resultMessage.status
                    }
                );
                if (match.kind === 'matched') {
                    const settledIdx = this.settledSyntheticCommands.findIndex(
                        (entry) => entry.callId === match.entry.callId
                    );
                    if (settledIdx >= 0) {
                        const exactTaskMatch = match.entry.taskId !== undefined
                            && matchesBackgroundTaskId(item.resultMessage.id, match.entry.taskId);
                        if (!exactTaskMatch) {
                            if (item.turnEndedAt === undefined) continue;
                            // An older wakeup completion may already be inside this window.
                            const steps = readAgyTranscriptStepsAfter(this.brainDir, acpSessionId, item.turnStartStepIndex);
                            const userIndex = steps.findIndex(step => step.source === 'USER_EXPLICIT' && step.type === 'USER_INPUT');
                            const responseRecorded = userIndex >= 0 && steps.some((step, index) => index > userIndex
                                && agyTerminalPlannerEndIndex(steps, index) !== null
                                && (Boolean(step.tool_calls?.length) || item.streamedTexts?.has(step.content?.trim() ?? ''))
                            );
                            if (!responseRecorded && Date.now() - item.turnEndedAt < this.reactiveTimings.maxIdleMs) continue;
                            if (!responseRecorded) {
                                this.retainedAmbiguousCompletions.splice(idx, 1);
                                idx -= 1;
                                progressed = true;
                                if (item.callMessage && turn) {
                                    this.emitDeferredLiveCommandCall(turn, item.callMessage);
                                } else if (item.callMessage) {
                                    this.forwardAgentMessage(this.showQuestionCard(item.callMessage));
                                }
                                if (turn) {
                                    turn.generation.observe(item.resultMessage);
                                    this.trackOpenCommand(turn, item.resultMessage, false);
                                }
                                this.forwardAgentMessage(this.showQuestionCard(item.resultMessage));
                                continue;
                            }
                        }
                        this.retainedAmbiguousCompletions.splice(idx, 1);
                        idx -= 1;
                        progressed = true;
                        if (turn) turn.corroboratedSyntheticMatches += 1;
                        this.settledSyntheticCommands.splice(settledIdx, 1);
                        continue;
                    }
                    this.retainedAmbiguousCompletions.splice(idx, 1);
                    idx -= 1;
                    progressed = true;
                    if (turn) turn.corroboratedSyntheticMatches += 1;
                    this.nativeToolNames.set(match.entry.callId, 'run_command');
                    const effectiveResult: AgentMessage = { ...item.resultMessage, id: match.entry.callId };
                    if (turn) {
                        turn.generation.observe(effectiveResult);
                        this.trackOpenCommand(turn, effectiveResult, false);
                    } else {
                        const bgIdx = this.backgroundCommands.findIndex((entry) => entry.callId === match.entry.callId);
                        if (bgIdx >= 0) this.backgroundCommands.splice(bgIdx, 1);
                        this.noteBackgroundTaskSettled(match.entry.callId);
                    }
                    this.forwardAgentMessage(this.showQuestionCard(effectiveResult));
                } else if (match.kind === 'none') {
                    this.retainedAmbiguousCompletions.splice(idx, 1);
                    idx -= 1;
                    progressed = true;
                    if (item.callMessage && turn) {
                        this.emitDeferredLiveCommandCall(turn, item.callMessage);
                    } else if (item.callMessage) {
                        this.forwardAgentMessage(this.showQuestionCard(item.callMessage));
                    }
                    if (turn) {
                        turn.generation.observe(item.resultMessage);
                        this.trackOpenCommand(turn, item.resultMessage, false);
                    }
                    this.forwardAgentMessage(this.showQuestionCard(item.resultMessage));
                }
            }
        }
    }

    private reconcileSyntheticCommandMessage(
        turn: AgyTurn,
        message: AgentMessage
    ): { message: AgentMessage; suppressForward: boolean; skipTracking?: boolean } {
        if ((message.type === 'tool_call' || message.type === 'tool_result') && this.syntheticCallAliases.has(message.id)) {
            const syntheticId = this.syntheticCallAliases.get(message.id)!;
            const settledIdx = this.settledSyntheticCommands.findIndex((entry) => entry.callId === syntheticId);
            if (message.type === 'tool_result') {
                this.syntheticCallAliases.delete(message.id);
                if (settledIdx >= 0) {
                    this.settledSyntheticCommands.splice(settledIdx, 1);
                }
            }
            if (settledIdx >= 0) {
                return { message: { ...message, id: syntheticId }, suppressForward: true, skipTracking: true };
            }
            return { message: { ...message, id: syntheticId }, suppressForward: message.type === 'tool_call' };
        }
        const acpSessionId = this.acpSessionId;
        if (!acpSessionId) return { message, suppressForward: false };

        if (
            message.type === 'tool_call'
            && message.nativeName === 'run_command'
            && message.status !== 'pending'
            && !turn.commandCallIds.includes(message.id)
            && !turn.priorBackgroundCallIds.has(message.id)
        ) {
            if (!turn.commandArrivalOrder.includes(message.id)) {
                turn.commandArrivalOrder.push(message.id);
            }
            const nativeArgs = message.nativeArgs && typeof message.nativeArgs === 'object' && !Array.isArray(message.nativeArgs)
                ? (message.nativeArgs as Record<string, unknown>)
                : undefined;
            const aliasedCallIds = new Set(this.syntheticCallAliases.values());
            const match = inspectSyntheticBackgroundCommandMatch(
                this.brainDir,
                acpSessionId,
                [
                    ...this.backgroundCommands,
                    ...this.settledSyntheticCommands.filter((entry) => !aliasedCallIds.has(entry.callId))
                ],
                turn.turnStartStepIndex,
                { liveCallId: message.id, nativeArgs, callStatus: message.status }
            );
            if (match.kind === 'matched') {
                turn.deferredLiveCommandCalls.delete(message.id);
                turn.commandArrivalOrder = turn.commandArrivalOrder.filter((id) => id !== message.id);
                turn.corroboratedSyntheticMatches += 1;
                this.syntheticCallAliases.set(message.id, match.entry.callId);
                const isAlreadySettled = this.settledSyntheticCommands.some(
                    (entry) => entry.callId === match.entry.callId
                );
                return {
                    message: { ...message, id: match.entry.callId },
                    suppressForward: true,
                    ...(isAlreadySettled ? { skipTracking: true } : {})
                };
            }
            if (match.kind === 'ambiguous') {
                turn.deferredLiveCommandCalls.set(message.id, message);
                return { message, suppressForward: true, skipTracking: true };
            }
            turn.deferredLiveCommandCalls.delete(message.id);
        }

        if (message.type === 'tool_result') {
            const deferredCall = turn.deferredLiveCommandCalls.get(message.id);
            if (deferredCall) {
                turn.deferredLiveCommandCalls.delete(message.id);
            }
            if (deferredCall || !this.nativeToolNames.has(message.id)) {
                // A result that names a task the transcript already settled is that task's duplicate.
                if (!deferredCall && this.isSettledFromTranscript(message)) {
                    return { message, suppressForward: true, skipTracking: true };
                }
                const nativeArgs = deferredCall?.nativeArgs
                    && typeof deferredCall.nativeArgs === 'object'
                    && !Array.isArray(deferredCall.nativeArgs)
                    ? (deferredCall.nativeArgs as Record<string, unknown>)
                    : undefined;
                const match = inspectSyntheticBackgroundCommandMatch(
                    this.brainDir,
                    acpSessionId,
                    [...this.backgroundCommands, ...this.settledSyntheticCommands],
                    turn.turnStartStepIndex,
                    {
                        liveCallId: message.id,
                        nativeArgs,
                        resultOutput: message.output,
                        resultStatus: message.status
                    }
                );
                if (match.kind === 'matched') {
                    const settledIdx = this.settledSyntheticCommands.findIndex(
                        (entry) => entry.callId === match.entry.callId
                    );
                    if (settledIdx >= 0) {
                        const exactTaskMatch = match.entry.taskId !== undefined
                            && matchesBackgroundTaskId(message.id, match.entry.taskId);
                        if (exactTaskMatch) {
                            turn.corroboratedSyntheticMatches += 1;
                            this.settledSyntheticCommands.splice(settledIdx, 1);
                            return { message: { ...message, id: match.entry.callId }, suppressForward: true, skipTracking: true };
                        }
                        this.retainedAmbiguousCompletions.push({
                            turnStartStepIndex: turn.turnStartStepIndex,
                            callMessage: deferredCall,
                            resultMessage: message,
                            nativeArgs
                        });
                        return { message, suppressForward: true, skipTracking: true };
                    }
                    turn.corroboratedSyntheticMatches += 1;
                    this.nativeToolNames.set(match.entry.callId, 'run_command');
                    return { message: { ...message, id: match.entry.callId }, suppressForward: false };
                }
                if (match.kind === 'ambiguous') {
                    this.retainedAmbiguousCompletions.push({
                        turnStartStepIndex: turn.turnStartStepIndex,
                        callMessage: deferredCall,
                        resultMessage: message,
                        nativeArgs
                    });
                    return { message, suppressForward: true, skipTracking: true };
                }
                if (deferredCall) {
                    this.emitDeferredLiveCommandCall(turn, deferredCall);
                }
            }
        }

        return { message, suppressForward: false };
    }

    private handleTurnUpdate(turn: AgyTurn, message: AgentMessage): void {
        switch (message.type) {
            case 'usage':
                this.forwardContextUsage(message);
                if (hasProcessedUsage(message) || !hasContextFields(message)) {
                    turn.usage = addAgyUsage(turn.usage, message);
                    turn.requests[0]!.usage = addAgyUsage(turn.requests[0]!.usage, message);
                }
                return;
            case 'turn_complete':
                turn.stopReason = message.stopReason;
                if (typeof message.numTurns === 'number' && Number.isFinite(message.numTurns) && message.numTurns > 0) {
                    turn.numTurns = message.numTurns;
                }
                return;
            default: {
                if (this.usesLiveWakeupRendering()) {
                    const idle = this.turn !== turn;
                    if (idle && this.handlerOwnerTurn !== turn) {
                        this.handlerOwnerTurn = turn;
                        // Only this wakeup's commands count: not a finished or cancelled prompt's own.
                        turn.openCommands.clear();
                        turn.commandCallIds.length = 0;
                        turn.commandArrivalOrder.length = 0;
                    }
                    if (message.type === 'tool_call' && message.nativeName === 'run_command') {
                        const agentId = parseToolCallLifetimeId(message.id) ?? message.id;
                        // A start while a Stop is being drained (the stopped wakeup, or the aborted turn itself) is recorded and dropped.
                        const stopping = idle ? this.discardingStoppedStarts : turn.aborted;
                        if (stopping) this.rememberStoppedWakeupCall(agentId);
                        if (stopping || this.stoppedWakeupCallIds.has(agentId)) return;
                    }
                }
                turn.sawActivity = true;
                turn.acknowledge();
                const reconciled = this.reconcileSyntheticCommandMessage(turn, message);
                if (reconciled.skipTracking) {
                    return;
                }
                const effective = reconciled.message;
                turn.generation.observe(effective);
                if (effective.type === 'text' && !effective.live) {
                    const trimmed = effective.text.trim();
                    if (trimmed) {
                        turn.streamedTextCounts.set(trimmed, (turn.streamedTextCounts.get(trimmed) ?? 0) + 1);
                    }
                }
                this.trackOpenCommand(turn, effective, !reconciled.suppressForward);
                if (!reconciled.suppressForward) {
                    this.forwardAgentMessage(this.showQuestionCard(effective));
                }
                if (effective.type === 'tool_result' && this.retainedAmbiguousCompletions.length > 0) {
                    this.reconcileRetainedAmbiguousCompletions(turn);
                }
            }
        }
    }

    /**
     * agy's ask_question, shown as the question card on its tool call. Never
     * answered automatically: the user's choice goes back as agy's answer.
     */
    private async handleQuestion(request: FormElicitationRequest): Promise<FormElicitationResponse> {
        const form = parseAgyQuestionForm(request);
        const permissionHandler = this.permissionHandler;
        // Not shown to the user, so not declined by them either.
        if (!form || !permissionHandler) return { action: 'cancel' };
        // Only a live turn can be asked on: after Stop, or once that turn has
        // ended, nothing would settle the card.
        if (!this.turn || this.turn.aborted || this.shouldExit) return { action: 'cancel' };
        // Shown on agy's tool call card (toolCallId). The request id is the
        // backend's id for this question, unless that id was already used.
        const preferredId = request.requestId ?? form.toolCallId;
        const id = preferredId && !permissionHandler.isUsed(preferredId)
            ? preferredId
            : `agy-question-${randomUUID()}`;
        const shownLabels = form.toolCallId ? this.questionLabels.get(form.toolCallId) : undefined;
        const answer = await permissionHandler.askUser(id, QUESTION_TOOL_NAME, questionCardInput(form.questions), form.toolCallId ?? undefined);
        if (answer.decision === 'abort') return { action: 'cancel' };
        if (answer.decision === 'denied') return { action: 'decline' };
        const content = agyQuestionContent(form.questions, answer.answers, shownLabels);
        // An approval without a usable answer must not become an empty answer.
        return Object.keys(content).length > 0 ? { action: 'accept', content } : { action: 'decline' };
    }

    private showQuestionCard(message: AgentMessage): AgentMessage {
        const shown = asQuestionCard(message);
        if (shown.shownLabels && message.type === 'tool_call') this.questionLabels.set(message.id, shown.shownLabels);
        return shown.message;
    }

    /** Tracks commands agy moved to the background; the generation clock reads the same updates. */
    private trackOpenCommand(turn: AgyTurn, message: AgentMessage, recordCallOrdinal = true): void {
        if (message.type !== 'tool_call' && message.type !== 'tool_result') return;
        const isPriorBackground = turn.priorBackgroundCallIds.has(message.id)
            || this.backgroundCommands.some((entry) => entry.callId === message.id);
        if (isPriorBackground) {
            turn.priorBackgroundCallIds.add(message.id);
        }
        if (
            recordCallOrdinal
            && !isPriorBackground
            && message.type === 'tool_call'
            && message.nativeName === 'run_command'
        ) {
            if (!turn.commandArrivalOrder.includes(message.id)) {
                turn.commandArrivalOrder.push(message.id);
            }
            if (!turn.commandCallIds.includes(message.id)) {
                turn.commandCallIds.push(message.id);
                turn.commandCallIds.sort(
                    (a, b) => turn.commandArrivalOrder.indexOf(a) - turn.commandArrivalOrder.indexOf(b)
                );
            }
        }
        // Only a command agy reports as running counts: one still waiting
        // for approval (pending) did not start, whatever happens to the turn.
        if (message.type === 'tool_call' && message.nativeName === 'run_command' && message.status === 'in_progress') {
            turn.openCommands.add(message.id);
            turn.bgTaskDescriptions.set(message.id, backgroundTaskDescription(message));
            const rawCommandLine = message.nativeArgs && typeof message.nativeArgs === 'object'
                && !Array.isArray(message.nativeArgs)
                ? (message.nativeArgs as { CommandLine?: unknown }).CommandLine
                : undefined;
            if (typeof rawCommandLine === 'string' && rawCommandLine.trim().length > 0) {
                turn.bgCommandLines.set(message.id, rawCommandLine);
            }
        } else if (message.status !== 'in_progress') {
            turn.openCommands.delete(message.id);
            turn.bgCommandLines.delete(message.id);
            const bgIdx = this.backgroundCommands.findIndex((entry) => entry.callId === message.id);
            if (bgIdx >= 0) this.backgroundCommands.splice(bgIdx, 1);
            this.noteBackgroundTaskSettled(message.id);
        }
    }

    /**
     * The hub's background-task indicator reads Claude's
     * `system/background_tasks_changed` snapshot off the agent output stream
     * (hub/src/sync/backgroundTasks.ts); agy reuses the shape so hub and web
     * need no changes. Full snapshot on every membership change, empty once
     * nothing runs — the launcher skips redundant snapshots itself, and the
     * hub drops identical ones.
     */
    private emitBackgroundTasksSnapshot(): void {
        const ids = [...this.activeBgTasks.keys()];
        if (ids.length === this.lastBgSnapshotIds.length
            && ids.every((id, index) => id === this.lastBgSnapshotIds[index])) return;
        this.lastBgSnapshotIds = ids;
        this.session.client.sendClaudeSessionMessage({
            type: 'system',
            uuid: randomUUID(),
            subtype: 'background_tasks_changed',
            tasks: ids.map((id) => ({
                task_id: id,
                task_type: 'local_bash',
                description: this.activeBgTasks.get(id) ?? ''
            }))
        } as RawJSONLines);
    }

    /** One background command reported its end; an empty list once none remain. */
    private noteBackgroundTaskSettled(callId: string): void {
        if (!this.activeBgTasks.delete(callId)) return;
        this.emitBackgroundTasksSnapshot();
    }

    /** Drops indicator entries whose command the transcript state already settled. */
    private retireSettledBackgroundTasks(): void {
        let changed = false;
        for (const id of [...this.activeBgTasks.keys()]) {
            if (!this.backgroundCommands.some((entry) => entry.callId === id)) {
                this.activeBgTasks.delete(id);
                changed = true;
            }
        }
        if (changed) this.emitBackgroundTasksSnapshot();
    }

    /**
     * Settles any open background commands whose completion `SYSTEM_MESSAGE` or
     * `manage_task` kill already landed in `transcript.jsonl` up to `maxStepIndex`
     * without an accompanying live ACP update (for instance after `parked_on_tool`
     * reattach, user preemption, or `timed_out`).
     */
    private settleTranscriptBackgroundCommands(maxStepIndex?: number, recordReplayDedup = false): void {
        const acpSessionId = this.acpSessionId;
        if (!acpSessionId || this.backgroundCommands.length === 0) return;

        const syntheticByCallId = new Map(
            this.backgroundCommands
                .filter((entry) => entry.synthetic)
                .map((entry) => [entry.callId, entry] as const)
        );
        const settled = settleCompletedBackgroundCommandsFromTranscript(
            this.brainDir,
            acpSessionId,
            this.backgroundCommands,
            maxStepIndex
        );
        if (settled.length === 0) return;

        for (const item of settled) {
            if (recordReplayDedup && item.taskId) {
                this.settledReplayTaskIds.add(item.taskId);
            }
            const syntheticEntry = syntheticByCallId.get(item.callId);
            if (
                recordReplayDedup
                && syntheticEntry
                && !this.settledSyntheticCommands.some((entry) => entry.callId === syntheticEntry.callId)
            ) {
                this.settledSyntheticCommands.push(syntheticEntry);
            }
            if (item.toolResult) {
                this.noteSettledFromTranscript(item.taskId);
                if (!this.nativeToolNames.has(item.callId)) {
                    this.nativeToolNames.set(item.callId, 'run_command');
                }
                this.forwardAgentMessage(this.showQuestionCard(item.toolResult));
            }
        }
        this.retireSettledBackgroundTasks();
    }

    /**
     * Registers background commands the transcript shows as still running but
     * the indicator does not know yet: a completed reactive wakeup can start
     * another background command while no ACP turn is open, so
     * closeBackgroundCommands never sees it. Mirrors that registration — the
     * command line as the description — and emits the complete snapshot.
     */
    private registerTranscriptBackgroundTasks(excludedCallIds?: ReadonlySet<string>): void {
        let changed = false;
        for (const entry of this.backgroundCommands) {
            if (entry.dismissedFromIndicator) continue;
            if (excludedCallIds?.has(entry.callId)) continue;
            if (this.activeBgTasks.has(entry.callId)) continue;
            const description = typeof entry.commandLine === 'string' && entry.commandLine.trim().length > 0
                ? entry.commandLine
                : entry.callId;
            this.activeBgTasks.set(entry.callId, description);
            changed = true;
        }
        if (changed) this.emitBackgroundTasksSnapshot();
    }

    /** Abort and session end clear the indicator with an empty snapshot. */
    private clearBackgroundTasksSnapshot(): void {
        if (this.activeBgTasks.size === 0 && this.lastBgSnapshotIds.length === 0) return;
        this.activeBgTasks.clear();
        this.emitBackgroundTasksSnapshot();
    }

    /**
     * Forwards ACP `usage_update` context snapshots as zero-token `token_count`
     * events so the composer status bar displays context window usage without
     * double-counting processed tokens (which hub indexes from `round-summary`).
     */
    private forwardContextUsage(message: AgentMessage): void {
        if (message.type !== 'usage' || !hasContextUsage(message)) return;
        const contextTokens = message.contextTokens!;
        const model = this.currentModelId;
        const reportedWindow = typeof message.contextWindow === 'number'
            && Number.isFinite(message.contextWindow)
            && message.contextWindow > 0
            ? message.contextWindow
            : undefined;
        // Reuse the last positive window for a used-only update on the same
        // session and model so the composer does not drop the limit/percentage.
        const contextWindow = reportedWindow
            ?? (this.lastContextUsage?.model === model ? this.lastContextUsage.contextWindow : undefined);
        const unchanged = this.lastContextUsage !== null
            && this.lastContextUsage.contextTokens === contextTokens
            && this.lastContextUsage.contextWindow === contextWindow
            && this.lastContextUsage.model === model;
        if (unchanged && this.messagesSinceContextUsage < CONTEXT_USAGE_REEMIT_AFTER_MESSAGES) {
            return;
        }
        this.lastContextUsage = { contextTokens, contextWindow, model };
        this.messagesSinceContextUsage = 0;
        this.forwardAgentMessage({
            type: 'usage',
            inputTokens: 0,
            outputTokens: 0,
            contextTokens,
            ...(contextWindow !== undefined ? { contextWindow } : {})
        });
    }

    private forwardAgentMessage(message: AgentMessage): void {
        const converted = convertAgentMessage(this.toCanonicalToolMessage(message), this.currentModelId);
        if (converted) {
            this.session.sendAgentMessage(converted);
            const isLiveSnapshot = (message.type === 'text' || message.type === 'reasoning') && message.live === true;
            if (converted.type !== 'token_count' && !isLiveSnapshot) {
                this.messagesSinceContextUsage += 1;
            }
        }

        switch (message.type) {
            case 'text':
                if (message.live) break;
                this.messageBuffer.addMessage(message.text, 'assistant');
                break;
            case 'tool_call':
                if (message.status === 'pending' || message.status === 'in_progress') {
                    this.messageBuffer.addMessage(`Tool: ${message.title ?? message.name}`, 'tool');
                }
                break;
            case 'error':
                this.messageBuffer.addMessage(message.message, 'status');
                break;
            case 'generated_image':
            case 'usage':
            case 'reasoning':
            case 'tool_result':
            case 'plan':
            case 'turn_complete':
            case 'round_summary':
                break;
            default: {
                const _exhaustive: never = message;
                return _exhaustive;
            }
        }
    }

    /** agy's own tool name picks the card; the open-command bookkeeping rides along. */
    private toCanonicalToolMessage(message: AgentMessage): AgentMessage {
        if (message.type === 'tool_call') {
            if (message.nativeName) this.nativeToolNames.set(message.id, message.nativeName);
            return mapAgyToolCall(message);
        }
        if (message.type === 'tool_result') {
            const nativeName = this.nativeToolNames.get(message.id);
            if (!this.backgroundCommands.some((entry) => entry.callId === message.id)) {
                this.nativeToolNames.delete(message.id);
            }
            return mapAgyToolResult(message, nativeName);
        }
        return message;
    }

    private reportTurnError(message: string): void {
        this.session.sendSessionEvent({ type: 'error', message });
        this.messageBuffer.addMessage(message, 'status');
    }

    private restorePrompt(turn: AgyTurn, text: string): void {
        turn.acknowledge();
        this.session.sendSessionEvent({ type: 'abort-restore', text });
    }

    private async cancelActiveTurn(): Promise<void> {
        const turn = this.turn;
        const wakeupAbort = this.reactiveWakeupAbort;
        if (wakeupAbort) {
            this.reactiveWakeupAbort = null;
            wakeupAbort.abort();
        }
        if (turn) {
            turn.aborted = true;
            this.session.client.updateAgentState((state) => ({ ...state, steeringActive: false }));
        }
        if ((turn || wakeupAbort) && this.usesLiveWakeupRendering()) this.discardingStoppedStarts = true;
        const backend = this.backend;
        const acpSessionId = this.acpSessionId;
        if (backend && acpSessionId && backend.isTransportAlive()) {
            if (turn) {
                // ACP cancel also ends open tool calls (the hard stop, unlike steer);
                // their final updates still flow to this turn's handler.
                await backend.cancelPrompt(acpSessionId);
                // prompt() waits for the previous turn's output to settle before it
                // sends; a cancel in that window reaches agy before the prompt.
                if (!backend.isPromptRequestInFlight()) this.cancelOnceSent(backend, acpSessionId, turn);
                if (turn.steers.length > 0) this.dropUnansweredSteers(backend, turn);
                this.restartIfCancelIgnored(backend, turn);
            } else if (wakeupAbort) {
                await backend.cancelPrompt(acpSessionId);
            }
        }
        await this.permissionHandler?.cancelAll('User aborted');
    }

    private cancelOnceSent(backend: AcpSdkBackend, acpSessionId: string, turn: AgyTurn): void {
        const timer = setInterval(() => {
            if (this.turn !== turn || this.backend !== backend) {
                clearInterval(timer);
                return;
            }
            if (backend.isPromptRequestInFlight()) {
                clearInterval(timer);
                void backend.cancelPrompt(acpSessionId);
            }
        }, PROMPT_SEND_POLL_MS);
        timer.unref?.();
    }

    /**
     * agy can record its final reply as DONE yet never answer `session/prompt`
     * (google-antigravity/antigravity-cli#1041, #1916), and it ignores
     * `session/cancel` then. Once agy's transcript shows that end and agy has
     * been silent for a while, the turn is closed by stopping agy; the next
     * prompt resumes the conversation.
     */
    private watchStalledTurn(turn: AgyTurn, backend: AcpSdkBackend, acpSessionId: string): () => void {
        const stalled = (): boolean => {
            if (this.turn !== turn || this.backend !== backend || turn.aborted) return false;
            // Until agy has the prompt, the transcript still ends in the previous reply.
            if (turn.sentAt === null) return false;
            if (Date.now() - Math.max(turn.sentAt, backend.getLastSessionUpdateAt()) < this.stalledTurnMs) return false;
            if (turn.steers.length > 0) return false;
            if (this.permissionHandler?.hasPendingRequests() || !backend.isPromptRequestInFlight()) return false;
            // Commands are judged by the transcript alone: agy may record their end only there.
            return isAgyTurnDoneInTranscript(readAgyTranscriptStepsAfter(this.brainDir, acpSessionId, -1), turn.turnStartStepIndex);
        };
        const timer = setInterval(() => {
            try {
                if (!stalled()) return;
            } catch (error) {
                logger.debug('[agy-acp] stalled-turn check failed', error);
                return;
            }
            clearInterval(timer);
            logger.warn('[agy-acp] agy finished its reply but did not end the turn; restarting it');
            this.session.sendSessionEvent({
                type: 'message',
                message: 'Antigravity finished but did not end the turn; restarting it.'
            });
            turn.stalled = true;
            turn.stalledLive = this.usesLiveWakeupRendering();
            this.backendLost = true;
            void this.retireBackend(backend);
        }, Math.min(this.stalledTurnMs, 5_000));
        timer.unref?.();
        return () => clearInterval(timer);
    }

    private restartIfCancelIgnored(backend: AcpSdkBackend, turn: AgyTurn): void {
        // Measured on agy's answers: HAPI's own wait for late output after
        // them must not count as agy ignoring the cancel.
        let answered = false;
        void Promise.allSettled([turn.mainAnswered, ...turn.steerAnswers]).then(() => { answered = true; });
        const timer = setTimeout(() => {
            if (answered || this.turn !== turn || this.backend !== backend) return;
            logger.warn('[agy-acp] agy did not stop the turn after cancel; restarting it');
            this.session.sendSessionEvent({
                type: 'message',
                message: 'Antigravity did not stop; restarting it.'
            });
            this.backendLost = true;
            this.reconcileSteerTranscriptSafely(turn);
            for (const abandon of turn.abandonSteers) abandon();
            turn.releaseSteerWait();
            void this.retireBackend(backend);
        }, this.cancelHardStopMs);
        timer.unref?.();
    }

    /**
     * A steer agy never answers would block the turn and the next turn's
     * config calls, so it is dropped after a grace period and agy is stopped,
     * so the abandoned request can neither write into the next turn nor run
     * on with approvals. Not done right away: the cancelled tool calls still
     * report their end through this turn's handler.
     */
    private dropUnansweredSteers(backend: AcpSdkBackend, turn: AgyTurn): void {
        let answered = false;
        void Promise.allSettled([...turn.steerAnswers]).then(() => { answered = true; });
        const timer = setTimeout(() => {
            if (answered || this.turn !== turn || this.backend !== backend) return;
            logger.warn('[agy-acp] agy did not answer a steer after cancel; dropping it');
            this.reconcileSteerTranscriptSafely(turn);
            for (const abandon of turn.abandonSteers) abandon();
            this.backendLost = true;
            turn.releaseSteerWait();
            void this.retireBackend(backend);
        }, this.steerCancelGraceMs);
        timer.unref?.();
    }

    private async handleAbort(): Promise<void> {
        const hadTurn = this.turn !== null || this.reactiveWakeupAbort !== null;
        await this.cancelActiveTurn();
        this.clearBackgroundTasksSnapshot();
        if (this.shouldExit) {
            this.backgroundCommands.length = 0;
            this.settledSyntheticCommands.length = 0;
            this.settledReplayTaskIds.clear();
            this.deferredTruncatedSystemSteps.clear();
            this.retainedAmbiguousCompletions.length = 0;
            this.syntheticCallAliases.clear();
        } else {
            // Stopping a turn or aborting while idle clears the indicator and
            // transient turn-local replay state while retaining prior background
            // command correlation so late completions still settle their original
            // Bash cards without re-surfacing in future running-task snapshots.
            for (const entry of this.backgroundCommands) {
                entry.dismissedFromIndicator = true;
            }
            this.syntheticCallAliases.clear();
        }
        this.abortController.abort();
        this.abortController = new AbortController();
        if (hadTurn) {
            this.session.sendSessionEvent({ type: 'message', message: 'Turn aborted' });
            this.messageBuffer.addMessage('Turn aborted', 'status');
        }
    }

    private async handleExitFromUi(): Promise<void> {
        await this.requestExit('exit', async () => {
            await this.handleAbort();
            await this.cancelPendingStart();
        });
    }

    /**
     * The runner archives the session and closes the client as soon as the kill
     * handler returns, so the bridge URL has to be unpublished there and not
     * only in cleanup, which may run after the client is gone. Idempotent: both
     * paths call it and only the first one owns the server.
     */
    private stopMcpBridge(): void {
        const server = this.happyServer;
        if (!server) return;
        this.happyServer = null;
        try {
            server.stop();
        } finally {
            // Guarded by URL so a bridge that replaced this one keeps its own.
            this.session.client.updateMetadata((metadata) => metadata.hapiMcpUrl === server.url
                ? { ...metadata, hapiMcpUrl: undefined }
                : metadata);
        }
    }

    private async handleKill(): Promise<void> {
        const turnSettled = this.turnSettled;
        this.clearBackgroundTasksSnapshot();
        this.stopMcpBridge();
        await this.requestExit('exit', async () => {
            await this.handleAbort();
            await this.cancelPendingStart();
        });
        await this.disconnectBackend();
        // The runner ends the session and closes the client as soon as kill
        // returns, so the turn must put its prompt back or confirm it first;
        // a stuck agy only delays that by the bound.
        if (turnSettled) {
            await waitForAcpShutdownSettlement(turnSettled, this.killSettleMs);
        }
    }

    protected async cleanup(): Promise<void> {
        this.settledSyntheticCommands.length = 0;
        this.settledReplayTaskIds.clear();
        this.deferredTruncatedSystemSteps.clear();
        this.clearAbortHandlers(this.session.client.rpcHandlerManager);
        this.session.client.rpcHandlerManager.registerHandler(RPC_METHODS.SteerQueuedMessage, async () => ({
            steered: false,
            error: 'Session ending'
        }));
        this.session.client.updateAgentState((state) => ({ ...state, steeringActive: false }));
        await this.permissionHandler?.cancelAll('Session ended');
        this.permissionHandler = null;
        const backend = this.backend;
        this.backend = null;
        backend?.setUsageUpdateListener?.(null);
        try {
            await this.disconnectBackend(backend);
        } finally {
            this.stopMcpBridge();
        }
        logger.debug('[agy-acp] cleanup done');
    }
}

/** Resolves on `wake` or when `signal` aborts. */
function waitForWake(signal: AbortSignal, register: (wake: () => void) => void): Promise<void> {
    return new Promise((resolve) => {
        const done = () => {
            signal.removeEventListener('abort', done);
            resolve();
        };
        if (signal.aborted) return resolve();
        signal.addEventListener('abort', done);
        register(done);
    });
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** agy releases before 1.5.0 have no `acp` subcommand, so name the floor. */
function describeAgyStartFailure(error: unknown): string {
    return `Failed to start agy acp (requires Antigravity CLI 1.5.0 or newer): ${errorMessage(error)}`;
}

export async function agyAcpRemoteLauncher(session: AgySession): Promise<'switch' | 'exit'> {
    const launcher = new AgyAcpRemoteLauncher(session);
    return launcher.launch();
}
