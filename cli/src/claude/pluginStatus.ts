import type { ApiSessionClient } from '@/api/apiSession';
import { AgentStateDisplayWriter, withStatusLine } from '@/agent/agentStateDisplay';
import type { SDKMessage } from './sdk';

// As much of a line as Claude Code draws in a terminal.
const MAX_STATUS_LINE = 2000;

/** Cuts between words, because the start of an address would be a wrong link. */
function cutLine(text: string): string {
    return text.length > MAX_STATUS_LINE ? text.slice(0, MAX_STATUS_LINE - 1).replace(/\S*$/, '…') : text;
}

type StatusSession = Pick<ApiSessionClient, 'updateAgentState' | 'getAgentStateSnapshot'>;

/**
 * Removes the lines of an earlier HAPI process from the persisted state. It
 * leaves them there when it ends outside its launcher (handoff to a terminal,
 * archive, crash).
 */
export function dropStalePluginStatus(session: StatusSession): void {
    if (!session.getAgentStateSnapshot?.()?.claudePluginStatus) return;
    session.updateAgentState(({ claudePluginStatus: _stale, ...state }) => state);
}

/**
 * Status lines that Claude Code plugins set with `$.ui.status`. With stream-json
 * there is no terminal to draw them in, so Claude Code sends each change as a
 * `system`/`ui_status` message instead: `{ plugin, text }`, `text` null to clear.
 */
export class ClaudePluginStatus {
    private lines: Record<string, string> = {};
    private processEnded = false;
    private readonly display: AgentStateDisplayWriter<'claudePluginStatus'>;

    constructor(session: StatusSession) {
        this.display = new AgentStateDisplayWriter(session, 'claudePluginStatus');
        dropStalePluginStatus(session);
    }

    /**
     * HAPI also ends the Claude process between turns (abort, mode change) and
     * starts the next one with the next prompt. Keep the lines until then; the
     * plugins of the new process set their own.
     */
    onProcessEnd(): void {
        this.processEnded = true;
    }

    /** Returns true for a status line, which does not belong in the transcript. */
    onMessage(message: SDKMessage): boolean {
        if (this.processEnded) {
            this.processEnded = false;
            this.clear();
        }
        if (message.type !== 'system' || message.subtype !== 'ui_status') return false;

        const { plugin, text } = message;
        if (typeof plugin === 'string' && (typeof text === 'string' || text == null)) {
            const lines = withStatusLine(this.lines, plugin, text && cutLine(text), MAX_STATUS_LINE);
            if (lines) this.publish(lines);
        }
        return true;
    }

    clear(): void {
        if (Object.keys(this.lines).length > 0) this.publish({});
    }

    private publish(lines: Record<string, string>): void {
        this.lines = lines;
        this.display.write(Object.keys(lines).length > 0 ? lines : undefined);
    }
}
