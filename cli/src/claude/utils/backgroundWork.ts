import { randomUUID } from 'node:crypto';
import type { BackgroundTerminal, BackgroundWorkRef } from '@hapi/protocol/backgroundWork';
import { findClaudeBackgroundLaunchId, findClaudeMovedToBackgroundId } from '@hapi/protocol/backgroundWork';
import type { RawJSONLines } from '../types';

const TASK_ID_PATTERN = /<task-id>([\s\S]*?)<\/task-id>/;
const TOOL_USE_ID_PATTERN = /<tool-use-id>([\s\S]*?)<\/tool-use-id>/;
const STATUS_PATTERN = /<status>([\s\S]*?)<\/status>/;
const SUMMARY_PATTERN = /<summary>([\s\S]*?)<\/summary>/;
const QUOTED_COMMAND_PREFIX = /^Background command "[\s\S]*"\s+(?=(?:completed|failed|exited|was stopped|didn't finish)\b)/i;
const EXIT_CODE_PATTERNS = [
    /\(exit code (-?\d+)\b/,
    /\bfailed with exit code (-?\d+)\b/,
    /\bexited with code (-?\d+)\b/
];
const NON_COMMAND_SUMMARY_PATTERN = /^(?:Monitor|Agent)\b/i;
const FAILED_STATUS_TAGS = new Set(['failed', 'killed', 'stopped']);

function summaryTail(summary: string): string {
    return summary.replace(QUOTED_COMMAND_PREFIX, '');
}

function parseSummaryExitCode(tail: string): number | null {
    for (const pattern of EXIT_CODE_PATTERNS) {
        const raw = pattern.exec(tail)?.[1];
        if (raw !== undefined) return Number(raw);
    }
    return null;
}

function asRecord(value: unknown): Record<string, unknown> | null {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null;
}

/**
 * Keeps the native background id reported by Bash results next to the call id
 * that started it. Both the completion notice and the task snapshot only carry
 * the native id, so this map is what links them back to the starting card.
 *
 * The tracker lives for one launcher process. A native id is bound on first
 * launch and released on completion; a later result with the same id must not
 * take over a live binding.
 */
export class ClaudeBackgroundWorkTracker {
    private reportedTasks = false;
    private readonly callIdByNativeId = new Map<string, string>();
    private readonly backgroundCallIds = new Set<string>();
    private readonly bashCallIds = new Set<string>();

    reset(): void {
        this.callIdByNativeId.clear();
        this.backgroundCallIds.clear();
        this.bashCallIds.clear();
    }

    observeToolUses(message: unknown): void {
        const record = asRecord(message);
        if (!record || record.type !== 'assistant') return;
        const inner = asRecord(record.message);
        if (!Array.isArray(inner?.content)) return;
        for (const block of inner.content) {
            const toolUse = asRecord(block);
            if (toolUse?.type !== 'tool_use') continue;
            if (typeof toolUse.id !== 'string' || toolUse.name !== 'Bash') continue;
            // A subagent's command has no card in the main timeline to update.
            if (record.parent_tool_use_id) continue;
            if (asRecord(toolUse.input)?.run_in_background === true) {
                this.backgroundCallIds.add(toolUse.id);
            } else {
                this.bashCallIds.add(toolUse.id);
            }
        }
    }

    annotateLaunch(logMessage: RawJSONLines): { logMessage: RawJSONLines; refs: BackgroundWorkRef[] } {
        if (logMessage.type !== 'user') return { logMessage, refs: [] };
        const blocks = (logMessage.message as { content?: unknown }).content;
        if (!Array.isArray(blocks)) return { logMessage, refs: [] };

        const refs: BackgroundWorkRef[] = [];
        const annotated = blocks.map((block) => {
            const record = asRecord(block);
            if (!record || record.type !== 'tool_result' || typeof record.tool_use_id !== 'string') return block;
            const callId = record.tool_use_id;
            const explicit = this.backgroundCallIds.has(callId);
            const foregroundBash = !explicit && this.bashCallIds.delete(callId);
            if (!explicit && !foregroundBash) return block;
            const nativeId = explicit
                ? findClaudeBackgroundLaunchId(record.content)
                : findClaudeMovedToBackgroundId(record.content);
            if (!nativeId) return block;
            if (this.callIdByNativeId.has(nativeId)) return block;
            if (foregroundBash) this.backgroundCallIds.add(callId);
            this.callIdByNativeId.set(nativeId, callId);
            const ref: BackgroundWorkRef = {
                moment: 'start',
                terminal: { status: 'running' },
                nativeId
            };
            refs.push(ref);
            return { ...record, background: ref };
        });

        if (refs.length === 0) return { logMessage, refs };
        return {
            logMessage: { ...logMessage, message: { ...logMessage.message, content: annotated } } as RawJSONLines,
            refs
        };
    }

    completeFromNotification(content: unknown): {
        callId: string;
        ref: BackgroundWorkRef;
        failed: boolean;
        summary: string;
    } | null {
        if (typeof content !== 'string' || !content.trimStart().startsWith('<task-notification>')) return null;
        const summary = SUMMARY_PATTERN.exec(content)?.[1]?.trim() ?? '';
        if (NON_COMMAND_SUMMARY_PATTERN.test(summary)) return null;

        const toolUseId = TOOL_USE_ID_PATTERN.exec(content)?.[1]?.trim();
        const nativeId = TASK_ID_PATTERN.exec(content)?.[1]?.trim();
        let callId: string | undefined;
        if (toolUseId) {
            if (this.backgroundCallIds.has(toolUseId)) {
                callId = toolUseId;
            }
        } else if (nativeId) {
            callId = this.callIdByNativeId.get(nativeId);
        }
        if (!callId) return null;

        this.backgroundCallIds.delete(callId);
        if (nativeId && this.callIdByNativeId.get(nativeId) === callId) {
            this.callIdByNativeId.delete(nativeId);
        } else {
            for (const [mappedNativeId, mappedCallId] of this.callIdByNativeId) {
                if (mappedCallId === callId) this.callIdByNativeId.delete(mappedNativeId);
            }
        }

        const tail = summaryTail(summary);
        const exitCode = parseSummaryExitCode(tail);
        const terminal: BackgroundTerminal = exitCode === null
            ? { status: 'unknown' }
            : { status: 'exited', exitCode };
        const statusTag = STATUS_PATTERN.exec(content)?.[1]?.trim().toLowerCase() ?? '';
        const failed = (exitCode !== null && exitCode !== 0)
            || FAILED_STATUS_TAGS.has(statusTag)
            || /\bwas stopped\b|didn't finish before the previous session ended/i.test(tail);
        return {
            callId,
            ref: { moment: 'complete', ...(nativeId ? { nativeId } : {}), terminal },
            failed,
            summary
        };
    }

    /** The empty snapshot to send once the Claude process is gone, or null when its last one was empty already. */
    closeSnapshot(): RawJSONLines | null {
        if (!this.reportedTasks) return null;
        this.reportedTasks = false;
        return { type: 'system', subtype: 'background_tasks_changed', uuid: randomUUID(), tasks: [] } as RawJSONLines;
    }

    withSnapshotCallIds(logMessage: RawJSONLines): RawJSONLines {
        if (logMessage.type !== 'system' || logMessage.subtype !== 'background_tasks_changed') return logMessage;
        const tasks = (logMessage as RawJSONLines & { tasks?: unknown }).tasks;
        if (!Array.isArray(tasks)) return logMessage;
        this.reportedTasks = tasks.length > 0;

        const linked = tasks.map((task) => {
            const record = asRecord(task);
            if (!record || typeof record.task_id !== 'string') return task;
            const callId = this.callIdByNativeId.get(record.task_id);
            return callId ? { ...record, callId } : task;
        });
        return { ...logMessage, tasks: linked } as RawJSONLines;
    }
}
