import type { ApiSessionClient } from '@/api/apiSession';
import type { AgentState } from '@/api/types';

type DisplayField = 'piExtensionUi' | 'claudePluginStatus';

// Caps keep a runaway extension from flooding the session state.
export const MAX_DISPLAY_KEYS = 16;
const MAX_DISPLAY_KEY = 64;

// OSC/CSI escape sequences, then any remaining control characters. Extensions
// often pass themed (ANSI-colored) text, which is meaningless in the web UI.
const ANSI_SEQUENCE = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b\[[0-?]*[ -/]*[@-~]|\u001b[@-Z\\-_]/g;
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]+/g;

export function sanitizeDisplayLine(value: string, max: number, keepIndent = false): string {
    const clean = value.replace(ANSI_SEQUENCE, '').replace(CONTROL_CHARS, ' ');
    return (keepIndent ? clean.trimEnd() : clean.trim()).slice(0, max);
}

// Keys identify entries, so use them verbatim; an over-long key is rejected
// rather than truncated or normalized (either could merge two different keys).
export function sanitizeDisplayKey(value: string): string {
    return value.length <= MAX_DISPLAY_KEY && value !== '__proto__' ? value : '';
}

/** `status` with this key's line replaced, or removed if there is no text; null if nothing changes. */
export function withStatusLine(
    status: Record<string, string>,
    rawKey: string,
    rawText: string | null | undefined,
    maxLine: number,
): Record<string, string> | null {
    const key = sanitizeDisplayKey(rawKey);
    if (!key) return null;
    const text = sanitizeDisplayLine(rawText ?? '', maxLine);
    const next = { ...status };
    if (!text) {
        if (!Object.hasOwn(next, key)) return null;
        delete next[key];
    } else {
        if (next[key] === text) return null;
        if (!Object.hasOwn(next, key) && Object.keys(next).length >= MAX_DISPLAY_KEYS) return null;
        next[key] = text;
    }
    return next;
}

// Display updates can arrive faster than the hub acknowledges writes, and the
// agent-state lock is shared with dialog requests. Coalesce them.
const PUBLISH_DELAY_MS = 1000;

/** Writes one display-only field of AgentState; undefined removes it. */
export class AgentStateDisplayWriter<K extends DisplayField> {
    private value?: AgentState[K];
    private timer: ReturnType<typeof setTimeout> | null = null;
    private queued = false;

    constructor(
        private readonly session: Pick<ApiSessionClient, 'updateAgentState'>,
        private readonly field: K,
    ) {}

    write(value: AgentState[K]): void {
        this.value = value;
        if (this.timer) return;
        this.timer = setTimeout(() => {
            this.timer = null;
            // The updater runs when the state lock is free and reads the latest
            // display then, so one waiting write is enough. More would hold up
            // dialog requests, which share the lock.
            if (this.queued) return;
            this.queued = true;
            let started = false;
            this.session.updateAgentState((currentState) => {
                // A version mismatch runs this again; by then the flag may
                // belong to the next write.
                if (!started) this.queued = false;
                started = true;
                const { [this.field]: _old, ...rest } = currentState;
                return (this.value === undefined ? rest : { ...rest, [this.field]: this.value }) as AgentState;
            });
        }, PUBLISH_DELAY_MS);
        this.timer.unref?.();
    }
}
