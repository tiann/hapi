import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    OpencodeToolCallReconciler,
    resolveOpencodeDatabasePath,
    type BackfillSendOutcome,
    type ReconcilerDatabase
} from './opencodeToolCallReconciler';
import type { AgentMessage } from '@/agent/types';

vi.mock('@/ui/logger', () => ({ logger: { debug: vi.fn(), warn: vi.fn() } }));
import { logger } from '@/ui/logger';

type PartFixture = {
    sessionId: string;
    callId: string;
    timeCreated: number;
    timeUpdated: number;
    data: Record<string, unknown>;
    /**
     * The row version the payload-by-key query serves: the second OpenCode
     * process may have updated the part between the metadata row read and
     * the payload fetch, so the two reads can legitimately disagree.
     */
    payload?: { timeCreated: number; timeUpdated: number; callId?: string };
};

type DbFixture = {
    sessions: Array<[id: string, parentId: string | null]>;
    parts: PartFixture[];
    withPartTable?: boolean;
};

type RecordedQuery = { sql: string; params: unknown[] };

/**
 * Synthetic single-row key for fixture part `index`: the reconciler fetches
 * a payload by `(message_id, ordinal)` only after a row survives the cheap
 * filters, so the fakes hand out stable keys here.
 */
function partKey(index: number): { message_id: string; ordinal: number } {
    return { message_id: `part-${index}`, ordinal: index };
}

function toolPart(overrides: {
    callId: string;
    name?: string;
    status?: string;
    timeCreated: number;
    timeUpdated: number;
    input?: unknown;
    content?: unknown;
    error?: unknown;
    metadata?: unknown;
    title?: unknown;
}): PartFixture {
    const state: Record<string, unknown> = {
        status: overrides.status ?? 'completed',
        input: overrides.input ?? { command: 'echo hi' },
        ...(overrides.metadata !== undefined ? { metadata: overrides.metadata } : {}),
        ...(overrides.content !== undefined ? { content: overrides.content } : {}),
        ...(overrides.error !== undefined ? { error: overrides.error } : {}),
        ...(overrides.title !== undefined ? { title: overrides.title } : {})
    };
    return {
        sessionId: 'ses_root',
        callId: overrides.callId,
        timeCreated: overrides.timeCreated,
        timeUpdated: overrides.timeUpdated,
        data: {
            type: 'tool',
            id: overrides.callId,
            name: overrides.name ?? 'shell',
            executed: false,
            state,
            time: { created: overrides.timeCreated, completed: overrides.timeUpdated }
        }
    };
}

/** A sqlite-shaped fake keyed on the statements the reconciler prepares. */
function fakeDb(fixture: DbFixture, recorded?: RecordedQuery[]): ReconcilerDatabase {
    return {
        prepare(sql: string) {
            const trimmed = sql.replace(/\s+/g, ' ').trim();
            if (trimmed.startsWith('SELECT name FROM sqlite_master')) {
                return {
                    all: () => [],
                    get: () => (fixture.withPartTable === false ? undefined : { name: 'session_part' })
                };
            }
            if (trimmed.startsWith('SELECT id FROM session_v2')) {
                return {
                    all: () => fixture.sessions.map(([id]) => ({ id })),
                    get: () => fixture.sessions[0] ?? undefined
                };
            }
            if (trimmed.startsWith('SELECT data')) {
                return {
                    all: () => [],
                    get: (messageId: unknown, ordinal: unknown) => {
                        recorded?.push({ sql: trimmed, params: [messageId, ordinal] });
                        const index = fixture.parts.findIndex((part, partIndex) =>
                            partKey(partIndex).message_id === messageId
                            && partKey(partIndex).ordinal === Number(ordinal));
                        if (index < 0) return undefined;
                        const part = fixture.parts[index]!;
                        return {
                            data: JSON.stringify(part.data),
                            time_created: part.payload?.timeCreated ?? part.timeCreated,
                            time_updated: part.payload?.timeUpdated ?? part.timeUpdated,
                            call_id: part.payload?.callId ?? part.callId
                        };
                    }
                };
            }
            if (trimmed.includes('FROM session_part')) {
                return {
                    all: (...params: unknown[]) => {
                        recorded?.push({ sql: trimmed, params });
                        const sessionId = params[0];
                        // Superset of the columns either query shape selects:
                        // the row query ignores `data`, the payload fetch
                        // reads it through the `get` branch above.
                        return fixture.parts
                            .map((part, index) => ({ part, index }))
                            .filter(({ part }) => part.sessionId === sessionId)
                            .map(({ part, index }) => ({
                                ...partKey(index),
                                call_id: part.callId,
                                time_created: part.timeCreated,
                                time_updated: part.timeUpdated,
                                data: JSON.stringify(part.data)
                            }));
                    },
                    get: () => undefined
                };
            }
            throw new Error(`unexpected statement: ${sql}`);
        },
        close: () => {}
    };
}

type RawPartRow = {
    message_id: string;
    ordinal: number;
    call_id: string | null;
    time_created: number;
    time_updated: number;
    data: string;
};

/** A db fake serving one root session and fixed raw tool-part rows. */
function singleRootDb(rows: RawPartRow[], fetched?: Array<{ message_id: string; ordinal: number }>): ReconcilerDatabase {
    return {
        prepare: (sql: string) => {
            if (sql.includes('sqlite_master')) return { all: () => [], get: () => ({ name: 'session_part' }) };
            if (sql.includes('FROM session_v2')) return { all: () => [{ id: 'ses_root' }], get: () => undefined };
            if (sql.startsWith('SELECT data')) {
                return {
                    all: () => [],
                    get: (messageId: unknown, ordinal: unknown) => {
                        fetched?.push({ message_id: String(messageId), ordinal: Number(ordinal) });
                        return rows.find(row => row.message_id === messageId && row.ordinal === Number(ordinal));
                    }
                };
            }
            if (sql.includes('FROM session_part')) return { all: () => rows, get: () => undefined };
            throw new Error(`unexpected statement: ${sql}`);
        },
        close: () => {}
    };
}

const ATTACHED_AT = 100_000;
const IN_WINDOW = ATTACHED_AT + 10_000;
const NOW = IN_WINDOW + 60_000;

type Emitted = { message: AgentMessage; createdAt: number; localId: string; nativeMessageId?: string };
type ToolCallMessage = Extract<AgentMessage, { type: 'tool_call' }>;
type ToolResultMessage = Extract<AgentMessage, { type: 'tool_result' }>;

/** Records one sent pair as its two messages, in send order. */
function recordPair(emitted: Emitted[], pair: {
    call: AgentMessage; callCreatedAt: number; callLocalId: string;
    result: AgentMessage; resultCreatedAt: number; resultLocalId: string;
    nativeMessageId: string;
}): void {
    emitted.push({ message: pair.call, createdAt: pair.callCreatedAt, localId: pair.callLocalId, nativeMessageId: pair.nativeMessageId });
    emitted.push({ message: pair.result, createdAt: pair.resultCreatedAt, localId: pair.resultLocalId, nativeMessageId: pair.nativeMessageId });
}

async function reconcile(fixture: DbFixture, options?: {
    now?: () => number;
    markSeen?: string[];
    runTwice?: boolean;
    recorded?: RecordedQuery[];
}): Promise<Emitted[]> {
    const emitted: Emitted[] = [];
    const reconciler = new OpencodeToolCallReconciler({
        rootSessionId: 'ses_root',
        attachedAtMs: ATTACHED_AT,
        isRuntimeBusy: () => false,
        onPair: pair => { recordPair(emitted, pair); return 'stored'; },
        databasePath: '/unused/opencode.db',
        openDatabase: async () => fakeDb(fixture, options?.recorded),
        now: options?.now ?? (() => NOW)
    });
    for (const id of options?.markSeen ?? []) reconciler.markSeen(id);
    await reconciler.runOnce();
    if (options?.runTwice) await reconciler.runOnce();
    return emitted;
}

describe('OpencodeToolCallReconciler', () => {
    beforeEach(() => {
        vi.mocked(logger.debug).mockClear();
        vi.mocked(logger.warn).mockClear();
    });

    it('emits the root session tool part as a tool-call + tool-result pair and leaves other sessions alone', async () => {
        const emitted = await reconcile({
            sessions: [['ses_root', null], ['ses_other', null]],
            parts: [
                {
                    ...toolPart({
                        callId: 'call-root',
                        timeCreated: IN_WINDOW,
                        timeUpdated: IN_WINDOW + 500,
                        metadata: { exit: 0 },
                        content: [{ type: 'text', text: 'file list' }, { type: 'text', text: 'done' }]
                    }),
                    sessionId: 'ses_root'
                },
                { ...toolPart({ callId: 'call-other', timeCreated: IN_WINDOW, timeUpdated: IN_WINDOW + 100 }), sessionId: 'ses_other' }
            ]
        });

        // The unrelated session's call is not part of this session's scope.
        expect(emitted).toHaveLength(2);

        const [rootCall, rootResult] = emitted;
        const rootCallMessage = rootCall.message as ToolCallMessage;
        const rootResultMessage = rootResult.message as ToolResultMessage;
        // Same message family the ACP path emits, under the same lifetime-id
        // spelling: <native call id>#<uuid>.
        expect(rootCallMessage).toMatchObject({
            type: 'tool_call',
            name: 'shell',
            input: { command: 'echo hi' },
            status: 'completed'
        });
        expect(rootCallMessage.id).toMatch(/^call-root#[0-9a-f-]{36}$/);
        // Content blocks resolve to the output text; stored metadata rides
        // alongside it, like the ACP adapter's rawOutput.
        expect(rootResultMessage).toEqual({
            type: 'tool_result',
            id: rootCallMessage.id,
            output: { output: 'file listdone', metadata: { exit: 0 } },
            status: 'completed'
        });
        // createdAt: the call card is placed at the part's creation, the
        // result at its completion.
        expect(rootCall.createdAt).toBe(IN_WINDOW);
        expect(rootResult.createdAt).toBe(IN_WINDOW + 500);
        // Both halves carry the native part's message id: the hub records it
        // on each row so a rewind keeps or drops the pair together.
        expect(rootCall.nativeMessageId).toBe('part-0');
        expect(rootResult.nativeMessageId).toBe('part-0');
    });

    it('keeps a stored PDF read confirmation text and drops the file block, like the live ACP projection', async () => {
        const emitted = await reconcile({
            sessions: [['ses_root', null]],
            parts: [toolPart({
                callId: 'call-pdf',
                timeCreated: IN_WINDOW,
                timeUpdated: IN_WINDOW + 500,
                metadata: { path: '/docs/report.pdf' },
                content: [
                    { type: 'text', text: 'PDF read successfully' },
                    { type: 'file', uri: 'data:application/pdf;base64,JVBERi0xLjQK', mime: 'application/pdf', name: 'report.pdf' }
                ]
            })]
        });
        const result = emitted[1].message as ToolResultMessage;
        // A live OpenCode card for this part carries the confirmation text:
        // its ACP projection keeps text and image blocks and drops the rest,
        // so the backfilled result must not forward the raw file block that
        // would make the normalizer reject the array and keep only metadata.
        expect(result).toEqual({
            type: 'tool_result',
            id: (emitted[0].message as ToolCallMessage).id,
            output: { output: 'PDF read successfully', metadata: { path: '/docs/report.pdf' } },
            status: 'completed'
        });
    });

    it('reports a failed call with the stored error, like the ACP failed update does', async () => {
        const emitted = await reconcile({
            sessions: [['ses_root', null]],
            parts: [toolPart({
                callId: 'call-err',
                status: 'error',
                timeCreated: IN_WINDOW,
                timeUpdated: IN_WINDOW + 100,
                metadata: { exit: 1 },
                error: { type: 'tool.execution', message: 'boom' }
            })]
        });
        const result = emitted[1].message;
        expect(result).toMatchObject({ type: 'tool_result', status: 'failed', output: { metadata: { exit: 1 }, error: { type: 'tool.execution', message: 'boom' } } });
        expect(emitted[0].message).toMatchObject({ type: 'tool_call', status: 'failed' });
    });

    it('names a backfilled call after its stored title, like the live card does', async () => {
        const emitted = await reconcile({
            sessions: [['ses_root', null]],
            parts: [toolPart({
                callId: 'call-titled',
                name: 'shell',
                title: 'echo X',
                timeCreated: IN_WINDOW,
                timeUpdated: IN_WINDOW + 100
            })]
        });
        const call = emitted[0].message as ToolCallMessage;
        expect(call.name).toBe('echo X');
        expect(call.title).toBe('echo X');
    });

    it('names a backfilled call after its tool name when the stored title is empty', async () => {
        const emitted = await reconcile({
            sessions: [['ses_root', null]],
            parts: [toolPart({
                callId: 'call-blank-title',
                name: 'shell',
                title: '',
                timeCreated: IN_WINDOW,
                timeUpdated: IN_WINDOW + 100
            })]
        });
        const call = emitted[0].message as ToolCallMessage;
        expect(call.name).toBe('shell');
        expect(call.title).toBeUndefined();
    });

    it('keeps the canonical Edit name when diff canonicalization fires, even with a title', async () => {
        const emitted = await reconcile({
            sessions: [['ses_root', null]],
            parts: [toolPart({
                callId: 'call-edit',
                name: 'edit',
                title: 'Edit a.ts',
                input: { filePath: 'a.ts', oldString: 'a', newString: 'b' },
                timeCreated: IN_WINDOW,
                timeUpdated: IN_WINDOW + 100
            })]
        });
        const call = emitted[0].message as ToolCallMessage;
        expect(call.name).toBe('Edit');
        expect(call.input).toEqual({ file_path: 'a.ts', old_string: 'a', new_string: 'b' });
    });

    it('carries the ACP kind a live OpenCode card would, so a titled shell card keeps the terminal view', async () => {
        const emitted = await reconcile({
            sessions: [['ses_root', null]],
            parts: [
                toolPart({ callId: 'call-bash', name: 'bash', title: 'echo X', timeCreated: IN_WINDOW, timeUpdated: IN_WINDOW + 100 }),
                toolPart({ callId: 'call-edit', name: 'edit', timeCreated: IN_WINDOW + 200, timeUpdated: IN_WINDOW + 300 }),
                toolPart({ callId: 'call-read', name: 'read', timeCreated: IN_WINDOW + 400, timeUpdated: IN_WINDOW + 500 }),
                toolPart({ callId: 'call-list', name: 'list', timeCreated: IN_WINDOW + 600, timeUpdated: IN_WINDOW + 700 }),
                toolPart({ callId: 'call-grep', name: 'grep', timeCreated: IN_WINDOW + 800, timeUpdated: IN_WINDOW + 900 }),
                toolPart({ callId: 'call-glob', name: 'glob', timeCreated: IN_WINDOW + 1000, timeUpdated: IN_WINDOW + 1100 }),
                toolPart({ callId: 'call-webfetch', name: 'webfetch', timeCreated: IN_WINDOW + 1200, timeUpdated: IN_WINDOW + 1300 }),
                toolPart({ callId: 'call-task', name: 'task', timeCreated: IN_WINDOW + 1400, timeUpdated: IN_WINDOW + 1500 })
            ]
        });
        // Live ACP tool cards carry OpenCode's ACP kind (e.g. `execute` for
        // shell commands) and the web picks the renderer from it; the
        // backfilled cards must map the stored tool name the same way.
        const calls = emitted.filter(entry => entry.message.type === 'tool_call');
        expect(calls.map(entry => (entry.message as ToolCallMessage).kind)).toEqual([
            'execute', 'edit', 'read', 'read', 'search', 'search', 'fetch', 'other'
        ]);
        // The titled shell call keeps its title AND its execute kind: the web
        // picks the terminal view from the kind, not the name.
        const bashCall = calls[0]!.message as ToolCallMessage;
        expect(bashCall).toMatchObject({ name: 'echo X', title: 'echo X', kind: 'execute' });
    });

    it('skips parts created before the attach window', async () => {
        const emitted = await reconcile({
            sessions: [['ses_root', null]],
            parts: [toolPart({ callId: 'call-old', timeCreated: ATTACHED_AT - 2_001, timeUpdated: IN_WINDOW })]
        });
        expect(emitted).toEqual([]);
    });

    it('skips a part created a moment before attach even though it is terminal and aged', async () => {
        // The window starts exactly at the attach moment: a part created
        // before this run attached may already have been shown by an earlier
        // run (the hub holds its card under that run's lifetime ids), so
        // re-emitting it under a fresh lifetime id would duplicate the card.
        const emitted = await reconcile({
            sessions: [['ses_root', null]],
            parts: [toolPart({ callId: 'call-pre-attach', timeCreated: ATTACHED_AT - 1, timeUpdated: IN_WINDOW })]
        });
        expect(emitted).toEqual([]);
    });

    it('keeps a part created exactly at the attach moment', async () => {
        const emitted = await reconcile({
            sessions: [['ses_root', null]],
            parts: [toolPart({ callId: 'call-edge', timeCreated: ATTACHED_AT, timeUpdated: IN_WINDOW })]
        });
        expect(emitted).toHaveLength(2);
    });

    it('skips a non-terminal part until it turns terminal, then emits it once', async () => {
        const fixture: DbFixture = {
            sessions: [['ses_root', null]],
            parts: [toolPart({ callId: 'call-run', status: 'running', timeCreated: IN_WINDOW, timeUpdated: IN_WINDOW + 100 })]
        };
        expect(await reconcile(fixture)).toEqual([]);

        fixture.parts[0] = toolPart({ callId: 'call-run', timeCreated: IN_WINDOW, timeUpdated: IN_WINDOW + 100 });
        const emitted = await reconcile(fixture);
        expect(emitted).toHaveLength(2);
        expect(emitted[0].message).toMatchObject({ type: 'tool_call', status: 'completed' });
    });

    it('waits for the terminal result to age past the ACP race margin', async () => {
        let now = NOW;
        const emitted: Emitted[] = [];
        const reconciler = new OpencodeToolCallReconciler({
            rootSessionId: 'ses_root',
            attachedAtMs: ATTACHED_AT,
            isRuntimeBusy: () => false,
            onPair: pair => { recordPair(emitted, pair); return 'stored'; },
            databasePath: '/unused/opencode.db',
            openDatabase: async () => fakeDb({
                sessions: [['ses_root', null]],
                parts: [toolPart({ callId: 'call-fresh', timeCreated: IN_WINDOW, timeUpdated: now - 1_000 })]
            }),
            now: () => now
        });
        // time_updated is only 1s old: HAPI's own ACP delivery may still be in
        // flight for this call.
        await reconciler.runOnce();
        expect(emitted).toEqual([]);
        now += 3_000;
        await reconciler.runOnce();
        expect(emitted).toHaveLength(2);
    });

    it('skips ids already shown over ACP, from lifetime ids', async () => {
        const emitted = await reconcile({
            sessions: [['ses_root', null]],
            parts: [
                { ...toolPart({ callId: 'call-shown', timeCreated: IN_WINDOW, timeUpdated: IN_WINDOW + 100 }), sessionId: 'ses_root' },
                { ...toolPart({ callId: 'call-new', timeCreated: IN_WINDOW, timeUpdated: IN_WINDOW + 300 }), sessionId: 'ses_root' }
            ]
        }, {
            // The ACP path's id for the shown root call: its lifetime id.
            markSeen: ['call-shown#3f0e8b9a-1d2c-4e5f-8a9b-0c1d2e3f4a5b']
        });
        const callIds = emitted.filter(entry => entry.message.type === 'tool_call').map(entry => (entry.message as { id: string }).id);
        expect(callIds).toHaveLength(1);
        expect(callIds[0]).toMatch(/^call-new#/);
    });

    it('keeps a live match bound when a nearer same-call-id part appears later', async () => {
        const now = NOW + 10_000;
        const fixture: DbFixture = {
            sessions: [['ses_root', null]],
            parts: [
                { ...toolPart({ callId: 'shell:0', timeCreated: NOW - 5_000, timeUpdated: NOW - 4_000 }), sessionId: 'ses_root' }
            ]
        };
        const emitted: Emitted[] = [];
        const reconciler = new OpencodeToolCallReconciler({
            rootSessionId: 'ses_root',
            attachedAtMs: ATTACHED_AT,
            isRuntimeBusy: () => false,
            onPair: pair => { recordPair(emitted, pair); return 'stored'; },
            databasePath: '/unused/opencode.db',
            openDatabase: async () => fakeDb(fixture),
            now: () => now
        });
        reconciler.markSeen('shell:0#3f0e8b9a-1d2c-4e5f-8a9b-0c1d2e3f4a5b');
        await reconciler.runOnce();
        expect(emitted).toHaveLength(0);

        fixture.parts.push({
            ...toolPart({ callId: 'shell:0', timeCreated: NOW - 1_000, timeUpdated: NOW - 500 }),
            sessionId: 'ses_root'
        });
        await reconciler.runOnce();

        const calls = emitted.filter(entry => entry.message.type === 'tool_call');
        expect(calls).toHaveLength(1);
        expect(calls[0].createdAt).toBe(NOW - 1_000);
    });

    it('backfills every stored occurrence of a call id an assistant message reused when none was shown live', async () => {
        // OpenCode copies the provider call id into every stored part, so two
        // assistant messages that both ran shell:0 leave two rows sharing the
        // call id under different messages. Neither occurrence reached HAPI
        // over ACP: both are backfill candidates, each under its own lifetime
        // id and local ids.
        const emitted = await reconcile({
            sessions: [['ses_root', null]],
            parts: [
                toolPart({ callId: 'shell:0', timeCreated: IN_WINDOW, timeUpdated: IN_WINDOW + 100 }),
                toolPart({ callId: 'shell:0', timeCreated: IN_WINDOW + 200, timeUpdated: IN_WINDOW + 300 })
            ]
        });
        expect(emitted).toHaveLength(4);
        const firstCall = emitted[0].message as ToolCallMessage;
        const secondCall = emitted[2].message as ToolCallMessage;
        expect(firstCall.id).toMatch(/^shell:0#[0-9a-f-]{36}$/);
        expect(secondCall.id).toMatch(/^shell:0#[0-9a-f-]{36}$/);
        // Two parts with the same call id in different messages get different
        // lifetime ids …
        expect(secondCall.id).not.toBe(firstCall.id);
        // … and their results follow their own call.
        expect((emitted[1].message as ToolResultMessage).id).toBe(firstCall.id);
        expect((emitted[3].message as ToolResultMessage).id).toBe(secondCall.id);
        // Attribution follows time order: the earlier stored part is the
        // first card.
        expect(emitted.map(entry => entry.createdAt)).toEqual([IN_WINDOW, IN_WINDOW + 100, IN_WINDOW + 200, IN_WINDOW + 300]);
        // Every send keeps its own stable local id.
        expect(emitted.map(entry => entry.localId)).toEqual([
            `opencode-backfill:${firstCall.id}:call`,
            `opencode-backfill:${firstCall.id}:result`,
            `opencode-backfill:${secondCall.id}:call`,
            `opencode-backfill:${secondCall.id}:result`
        ]);
    });

    it('backfills only the later occurrence of a reused call id when the first was shown live', async () => {
        // The live occurrence is first seen while the first call runs (its
        // own time window); the pass runs later, once both parts are
        // terminal and aged.
        let now = IN_WINDOW + 50;
        const emitted: Emitted[] = [];
        const reconciler = new OpencodeToolCallReconciler({
            rootSessionId: 'ses_root',
            attachedAtMs: ATTACHED_AT,
            isRuntimeBusy: () => false,
            onPair: pair => { recordPair(emitted, pair); return 'stored'; },
            databasePath: '/unused/opencode.db',
            openDatabase: async () => fakeDb({
                sessions: [['ses_root', null]],
                parts: [
                    toolPart({ callId: 'shell:0', timeCreated: IN_WINDOW, timeUpdated: IN_WINDOW + 100 }),
                    toolPart({ callId: 'shell:0', timeCreated: IN_WINDOW + 200, timeUpdated: IN_WINDOW + 300 })
                ]
            }),
            now: () => now
        });
        // The ACP path showed exactly one occurrence of shell:0: one
        // lifetime id is one occurrence (later status ticks of the same
        // occurrence reuse it).
        reconciler.markSeen('shell:0#3f0e8b9a-1d2c-4e5f-8a9b-0c1d2e3f4a5b');
        now = NOW;
        // The first stored occurrence is the one the live path showed (its
        // time window holds the first-seen time); only the later one is a
        // backfill candidate.
        await reconciler.runOnce();
        expect(emitted).toHaveLength(2);
        const call = emitted[0].message as ToolCallMessage;
        expect(call.id).toMatch(/^shell:0#/);
        expect(emitted[0].createdAt).toBe(IN_WINDOW + 200);
        expect((emitted[1].message as ToolResultMessage).id).toBe(call.id);
        expect(emitted[1].createdAt).toBe(IN_WINDOW + 300);
    });

    it('does not show a reused call id twice when the earlier occurrence was already backfilled', async () => {
        // The other process runs shell:0 first and the reconciler backfills
        // it. Later HAPI's own prompt reuses shell:0 and the live path shows
        // it: the next pass must not backfill HAPI's own call — its live
        // occurrence matches the later stored row by time, and the earlier
        // backfilled row stays in the backfilled set.
        const emitted: Emitted[] = [];
        const fixture: DbFixture = {
            sessions: [['ses_root', null]],
            parts: [
                toolPart({ callId: 'shell:0', timeCreated: IN_WINDOW, timeUpdated: IN_WINDOW + 100 })
            ]
        };
        const reconciler = new OpencodeToolCallReconciler({
            rootSessionId: 'ses_root',
            attachedAtMs: ATTACHED_AT,
            isRuntimeBusy: () => false,
            onPair: pair => { recordPair(emitted, pair); return 'stored'; },
            databasePath: '/unused/opencode.db',
            openDatabase: async () => fakeDb(fixture),
            now: () => NOW
        });
        // Pass 1: the other process's occurrence is the only row: backfilled.
        await reconciler.runOnce();
        expect(emitted).toHaveLength(2);
        // HAPI's own prompt later runs shell:0 in a second message: the live
        // path shows it (one occurrence) and the part is stored.
        fixture.parts.push(toolPart({ callId: 'shell:0', timeCreated: IN_WINDOW + 200, timeUpdated: IN_WINDOW + 300 }));
        reconciler.markSeen('shell:0#3f0e8b9a-1d2c-4e5f-8a9b-0c1d2e3f4a5b');
        // Pass 2: HAPI's own call is already shown live — no second emission.
        await reconciler.runOnce();
        expect(emitted).toHaveLength(2);
        // And the backfilled earlier occurrence is not re-emitted either.
        await reconciler.runOnce();
        expect(emitted).toHaveLength(2);
    });

    it('backfills the other process occurrence stored during a prompt and skips the shown live one', async () => {
        // While a HAPI prompt runs (the reconciler idle), the other process
        // stores shell:0 in the first message; HAPI's own shell:0 runs in
        // the second message and is shown live. After the prompt, the live
        // occurrence matches the stored row of its own time window, so the
        // never-shown first row is backfilled and the shown one is not.
        let now = IN_WINDOW + 250;
        const emitted: Emitted[] = [];
        const reconciler = new OpencodeToolCallReconciler({
            rootSessionId: 'ses_root',
            attachedAtMs: ATTACHED_AT,
            isRuntimeBusy: () => false,
            onPair: pair => { recordPair(emitted, pair); return 'stored'; },
            databasePath: '/unused/opencode.db',
            openDatabase: async () => fakeDb({
                sessions: [['ses_root', null]],
                parts: [
                    toolPart({ callId: 'shell:0', timeCreated: IN_WINDOW, timeUpdated: IN_WINDOW + 100 }),
                    toolPart({ callId: 'shell:0', timeCreated: IN_WINDOW + 200, timeUpdated: IN_WINDOW + 300 })
                ]
            }),
            now: () => now
        });
        // HAPI's own occurrence is shown while its own call runs.
        reconciler.markSeen('shell:0#3f0e8b9a-1d2c-4e5f-8a9b-0c1d2e3f4a5b');
        now = NOW;
        await reconciler.runOnce();
        expect(emitted).toHaveLength(2);
        const call = emitted[0].message as ToolCallMessage;
        expect(call.id).toMatch(/^shell:0#/);
        // The first stored row — the other process's, never shown — is the
        // backfilled one; the shown live row stays untouched.
        expect(emitted[0].createdAt).toBe(IN_WINDOW);
        expect((emitted[1].message as ToolResultMessage).id).toBe(call.id);
        expect(emitted[1].createdAt).toBe(IN_WINDOW + 100);
    });

    it('backfills a later external call that reuses the call id a rewind removed', async () => {
        // HAPI showed shell:0 live; a committed rewind deleted the part and
        // restarted matching at the commit time. A later external shell:0
        // created after the commit must be backfilled.
        let now = NOW;
        const fixture: DbFixture = {
            sessions: [['ses_root', null]],
            parts: [toolPart({ callId: 'shell:0', timeCreated: IN_WINDOW, timeUpdated: IN_WINDOW + 100 })]
        };
        const emitted: Emitted[] = [];
        const reconciler = new OpencodeToolCallReconciler({
            rootSessionId: 'ses_root',
            attachedAtMs: ATTACHED_AT,
            isRuntimeBusy: () => false,
            onPair: pair => { recordPair(emitted, pair); return 'stored'; },
            databasePath: '/unused/opencode.db',
            openDatabase: async () => fakeDb(fixture),
            now: () => now
        });
        reconciler.markSeen('shell:0#3f0e8b9a-1d2c-4e5f-8a9b-0c1d2e3f4a5b');
        await reconciler.runOnce();
        expect(emitted).toHaveLength(0);
        // The committed rewind deletes the part and advances the cutoff.
        fixture.parts = [];
        now = NOW + 1_000;
        reconciler.noteRewindCommitted('rewind-op', now);
        await reconciler.runOnce();
        expect(emitted).toHaveLength(0);
        // Another process stores shell:0 after the commit: backfilled.
        fixture.parts.push(toolPart({ callId: 'shell:0', timeCreated: NOW + 1_000, timeUpdated: NOW + 1_100 }));
        now = NOW + 5_000;
        await reconciler.runOnce();
        expect(emitted).toHaveLength(2);
        expect(emitted[0].message).toMatchObject({ type: 'tool_call' });
        expect(emitted[0].createdAt).toBe(NOW + 1_000);
    });

    it('skips an older pre-commit external call after rewind and backfills a later post-commit call with the same id', async () => {
        // A storage read failed while HAPI showed shell:0 live, and an older
        // unbackfilled external shell:0 from before the commit remains in
        // storage after the rewind. Moving the window start to the commit
        // time keeps the pre-commit part out of backfill without suppressing
        // a later post-commit shell:0.
        let now = NOW;
        let partQueryFails = true;
        const recorded: RecordedQuery[] = [];
        const olderExternal = toolPart({ callId: 'shell:0', timeCreated: ATTACHED_AT + 1_000, timeUpdated: ATTACHED_AT + 1_100 });
        const fixture: DbFixture = {
            sessions: [['ses_root', null]],
            parts: [olderExternal]
        };
        const emitted: Emitted[] = [];
        const inner = fakeDb(fixture, recorded);
        const reconciler = new OpencodeToolCallReconciler({
            rootSessionId: 'ses_root',
            attachedAtMs: ATTACHED_AT,
            isRuntimeBusy: () => false,
            onPair: pair => { recordPair(emitted, pair); return 'stored'; },
            databasePath: '/unused/opencode.db',
            openDatabase: async () => ({
                prepare: (sql: string) => {
                    const statement = inner.prepare(sql);
                    if (partQueryFails && sql.includes('FROM session_part') && !sql.startsWith('SELECT data')) {
                        return { all: () => { throw new Error('database is locked'); }, get: statement.get };
                    }
                    return statement;
                },
                close: () => inner.close()
            }),
            now: () => now
        });
        reconciler.markSeen('shell:0#3f0e8b9a-1d2c-4e5f-8a9b-0c1d2e3f4a5b');
        await reconciler.runOnce();
        expect(emitted).toHaveLength(0);
        partQueryFails = false;
        const commitAt = NOW + 1_000;
        now = commitAt;
        reconciler.noteRewindCommitted('rewind-op', commitAt);
        await reconciler.runOnce();
        // The pre-commit external call is excluded by the moved cutoff.
        expect(emitted).toHaveLength(0);
        const windowQueries = recorded.filter(entry => entry.sql.includes('time_created >= ?'));
        expect(windowQueries.at(-1)?.params[1]).toBe(commitAt);
        // A later external call reusing shell:0 after the commit is backfilled.
        fixture.parts.push(toolPart({ callId: 'shell:0', timeCreated: commitAt + 1_000, timeUpdated: commitAt + 1_100 }));
        now = commitAt + 5_000;
        await reconciler.runOnce();
        expect(emitted).toHaveLength(2);
        expect(emitted[0].createdAt).toBe(commitAt + 1_000);
    });

    it('does not exclude a call created after the first consumption when the same operation is consumed again', async () => {
        let now = 1_000_000;
        const fixture: DbFixture = { sessions: [['ses_root', null]], parts: [] };
        const emitted: Emitted[] = [];
        const reconciler = new OpencodeToolCallReconciler({
            rootSessionId: 'ses_root',
            attachedAtMs: 900_000,
            isRuntimeBusy: () => false,
            onPair: pair => { recordPair(emitted, pair); return 'stored'; },
            databasePath: '/unused/opencode.db',
            openDatabase: async () => fakeDb(fixture),
            now: () => now
        });
        reconciler.noteRewindCommitted('rewind-op', 1_000_000);
        // Another process completes a call after the commit while a retry
        // reports the same committed operation later.
        fixture.parts.push(toolPart({ callId: 'shell:0', timeCreated: 1_010_000, timeUpdated: 1_010_500 }));
        now = 1_100_000;
        reconciler.noteRewindCommitted('rewind-op', 1_100_000);
        now = 1_200_000;
        await reconciler.runOnce();
        expect(emitted).toHaveLength(2);
        expect(emitted[0].createdAt).toBe(1_010_000);
    });

    it('uses the recorded commit time, not the consumption time, as the rewind window start', async () => {
        const commitAt = 1_000_000;
        const consumedAt = 1_100_000;
        const fixture: DbFixture = {
            sessions: [['ses_root', null]],
            parts: [toolPart({ callId: 'shell:0', timeCreated: commitAt + 10_000, timeUpdated: commitAt + 10_500 })]
        };
        const emitted: Emitted[] = [];
        const recorded: RecordedQuery[] = [];
        const reconciler = new OpencodeToolCallReconciler({
            rootSessionId: 'ses_root',
            attachedAtMs: 900_000,
            isRuntimeBusy: () => false,
            onPair: pair => { recordPair(emitted, pair); return 'stored'; },
            databasePath: '/unused/opencode.db',
            openDatabase: async () => fakeDb(fixture, recorded),
            now: () => consumedAt
        });
        reconciler.noteRewindCommitted('rewind-op', commitAt);
        await reconciler.runOnce();
        expect(emitted).toHaveLength(2);
        expect(emitted[0].createdAt).toBe(commitAt + 10_000);
        const windowQueries = recorded.filter(entry => entry.sql.includes('time_created >= ?'));
        expect(windowQueries.at(-1)?.params[1]).toBe(commitAt);
    });

    it('keeps the window and retry state unchanged when a committed rewind has no recorded time', async () => {
        // A journal written by an older build carries no commit time: nothing
        // needs to move, so an unconfirmed call keeps its resend state and a
        // call created after attach is still backfilled.
        let now = 1_000_000;
        const fixture: DbFixture = {
            sessions: [['ses_root', null]],
            parts: [toolPart({ callId: 'shell:0', timeCreated: IN_WINDOW, timeUpdated: IN_WINDOW + 100 })]
        };
        const emitted: Emitted[] = [];
        let outcome: BackfillSendOutcome = 'unconfirmed';
        const recorded: RecordedQuery[] = [];
        const reconciler = new OpencodeToolCallReconciler({
            rootSessionId: 'ses_root',
            attachedAtMs: ATTACHED_AT,
            isRuntimeBusy: () => false,
            onPair: pair => { recordPair(emitted, pair); return outcome; },
            databasePath: '/unused/opencode.db',
            openDatabase: async () => fakeDb(fixture, recorded),
            now: () => now
        });
        await reconciler.runOnce();
        expect(emitted).toHaveLength(2);
        reconciler.noteRewindCommitted('rewind-op', undefined);
        // The unconfirmed call is retried under the same lifetime id inside
        // the unchanged window, and a call created after attach backfills too.
        outcome = 'stored';
        now += 10_000;
        await reconciler.runOnce();
        expect(emitted).toHaveLength(4);
        expect((emitted[2].message as ToolCallMessage).id).toBe((emitted[0].message as ToolCallMessage).id);
        expect(emitted[2].createdAt).toBe(IN_WINDOW);
        fixture.parts.push(toolPart({ callId: 'call-later', timeCreated: now + 1_000, timeUpdated: now + 1_100 }));
        now += 10_000;
        await reconciler.runOnce();
        expect(emitted).toHaveLength(6);
        expect(emitted[4].createdAt).toBe(1_011_000);
        const windowQueries = recorded.filter(entry => entry.sql.includes('time_created >= ?'));
        expect(windowQueries.at(-1)?.params[1]).toBe(ATTACHED_AT);
    });

    it('keeps surviving pre-commit calls un-duplicated after a rewind and backfills a later reused call id', async () => {
        let now = NOW;
        const fixture: DbFixture = {
            sessions: [['ses_root', null]],
            parts: [
                toolPart({ callId: 'shell:0', timeCreated: IN_WINDOW, timeUpdated: IN_WINDOW + 100 }),
                toolPart({ callId: 'call-kept', timeCreated: IN_WINDOW + 200, timeUpdated: IN_WINDOW + 300 })
            ]
        };
        const emitted: Emitted[] = [];
        const reconciler = new OpencodeToolCallReconciler({
            rootSessionId: 'ses_root',
            attachedAtMs: ATTACHED_AT,
            isRuntimeBusy: () => false,
            onPair: pair => { recordPair(emitted, pair); return 'stored'; },
            databasePath: '/unused/opencode.db',
            openDatabase: async () => fakeDb(fixture),
            now: () => now
        });
        reconciler.markSeen('shell:0#3f0e8b9a-1d2c-4e5f-8a9b-0c1d2e3f4a5b');
        await reconciler.runOnce();
        expect(emitted).toHaveLength(2);
        now = NOW + 1_000;
        reconciler.noteRewindCommitted('rewind-op', now);
        await reconciler.runOnce();
        expect(emitted).toHaveLength(2);
        fixture.parts.push(toolPart({ callId: 'shell:0', timeCreated: NOW + 2_000, timeUpdated: NOW + 2_100 }));
        now = NOW + 6_000;
        await reconciler.runOnce();
        expect(emitted).toHaveLength(4);
        expect(emitted[2].createdAt).toBe(NOW + 2_000);
    });

    it('clears pre-commit live occurrences so a post-rewind retry is matched cleanly and a later external call backfills', async () => {
        let now = 1_000;
        const fixture: DbFixture = {
            sessions: [['ses_root', null]],
            parts: [toolPart({ callId: 'shell:0', timeCreated: 1_000, timeUpdated: 1_100 })]
        };
        const emitted: Emitted[] = [];
        const reconciler = new OpencodeToolCallReconciler({
            rootSessionId: 'ses_root',
            attachedAtMs: 0,
            isRuntimeBusy: () => false,
            onPair: pair => { recordPair(emitted, pair); return 'stored'; },
            databasePath: '/unused/opencode.db',
            openDatabase: async () => fakeDb(fixture),
            now: () => now
        });
        reconciler.markSeen('shell:0#3f0e8b9a-1d2c-4e5f-8a9b-0c1d2e3f4a5b');
        now = 2_000;
        fixture.parts = [];
        reconciler.noteRewindCommitted('rewind-op', now);
        now = 3_000;
        fixture.parts.push(toolPart({ callId: 'shell:0', timeCreated: 3_000, timeUpdated: 3_500 }));
        reconciler.markSeen('shell:0#8a1c2d3e-4f5a-6b7c-8d9e-0f1a2b3c4d5e');
        now = 10_000;
        await reconciler.runOnce();
        expect(emitted).toEqual([]);
        now = 25_000;
        fixture.parts.push(toolPart({ callId: 'shell:0', timeCreated: 20_000, timeUpdated: 20_500 }));
        await reconciler.runOnce();
        expect(emitted).toHaveLength(2);
        expect(emitted[0].message).toMatchObject({ type: 'tool_call' });
        expect(emitted[0].createdAt).toBe(20_000);
        expect((emitted[1].message as ToolResultMessage).id).toBe((emitted[0].message as ToolCallMessage).id);
        await reconciler.runOnce();
        expect(emitted).toHaveLength(2);
    });

    it('drops pending retry state for a pre-commit part at a committed rewind while keeping acknowledged parts recorded', async () => {
        const commitAt = NOW;
        let now = commitAt;
        const fixture: DbFixture = {
            sessions: [['ses_root', null]],
            parts: [
                toolPart({ callId: 'call-pending', timeCreated: IN_WINDOW, timeUpdated: IN_WINDOW + 100 }),
                toolPart({ callId: 'call-acked', timeCreated: commitAt, timeUpdated: commitAt })
            ]
        };
        const emitted: Emitted[] = [];
        const acknowledged: string[][] = [];
        const reconciler = new OpencodeToolCallReconciler({
            rootSessionId: 'ses_root',
            attachedAtMs: ATTACHED_AT,
            terminalAgeMs: 0,
            isRuntimeBusy: () => false,
            onPair: pair => {
                recordPair(emitted, pair);
                return pair.call.type === 'tool_call' && pair.call.id.startsWith('call-pending#')
                    ? 'unconfirmed'
                    : 'stored';
            },
            onAcknowledgeSentLocalIds: localIds => { acknowledged.push(localIds); },
            databasePath: '/unused/opencode.db',
            openDatabase: async () => fakeDb(fixture),
            now: () => now
        });
        // Pass 1 at commitAt: call-pending enters retry state; call-acked is stored.
        await reconciler.runOnce();
        expect(emitted).toHaveLength(4);
        expect((emitted[0].message as ToolCallMessage).id).toMatch(/^call-pending#/);
        expect((emitted[2].message as ToolCallMessage).id).toMatch(/^call-acked#/);

        // Rewind commits at commitAt: pre-commit retry state is dropped, while
        // call-acked remains in the acknowledged set even though it stays in window.
        reconciler.noteRewindCommitted('rewind-op', commitAt);
        now = commitAt + 10_000;
        await reconciler.runOnce();
        expect(emitted).toHaveLength(4);
        expect(acknowledged).toHaveLength(0);
    });

    it('does not backfill a descendant session tool part even when it is terminal and in the window', async () => {
        // OpenCode's committed rewind deletes the rewound session's own
        // messages but leaves descendant sessions and their parts in
        // storage; a scope walk over parent_id would re-insert a
        // subagent's call into the rewound transcript. Only the attached
        // root session is read.
        const emitted = await reconcile({
            sessions: [['ses_root', null], ['ses_child1', 'ses_root']],
            parts: [
                { ...toolPart({ callId: 'call-child', timeCreated: IN_WINDOW, timeUpdated: IN_WINDOW + 100 }), sessionId: 'ses_child1' }
            ]
        });
        expect(emitted).toEqual([]);
    });

    it('emits each call at most once: the second pass is a no-op', async () => {
        const emitted = await reconcile({
            sessions: [['ses_root', null]],
            parts: [toolPart({ callId: 'call-once', timeCreated: IN_WINDOW, timeUpdated: IN_WINDOW + 100 })]
        }, { runTwice: true });
        expect(emitted).toHaveLength(2);
    });

    it('filters tool parts by the attach window in SQL', async () => {
        const recorded: RecordedQuery[] = [];
        await reconcile({
            sessions: [['ses_root', null], ['ses_child1', 'ses_root']],
            parts: [toolPart({ callId: 'call-win', timeCreated: IN_WINDOW, timeUpdated: IN_WINDOW + 100 })]
        }, { recorded });
        const queries = recorded.filter(entry => entry.sql.includes('time_created >= ?'));
        // Only the attached root session is read — the descendant session's
        // parts are never queried.
        expect(queries).toHaveLength(1);
        expect(queries[0]!.params[0]).toBe('ses_root');
        // The window starts exactly at the attach moment.
        expect(queries[0]!.params[1]).toBe(ATTACHED_AT);
    });

    it('reads payloads only for aged, unseen rows', async () => {
        const recorded: RecordedQuery[] = [];
        const emitted = await reconcile({
            sessions: [['ses_root', null]],
            parts: [
                // Shown over ACP: skipped on the row call_id.
                { ...toolPart({ callId: 'call-seen', timeCreated: IN_WINDOW, timeUpdated: IN_WINDOW + 100 }) },
                // Younger than the ACP race margin: not read yet.
                { ...toolPart({ callId: 'call-fresh', timeCreated: IN_WINDOW + 200, timeUpdated: NOW - 500 }) },
                // In window, aged and unseen: the only payload worth reading.
                { ...toolPart({ callId: 'call-new', timeCreated: IN_WINDOW + 400, timeUpdated: IN_WINDOW + 500 }) }
            ]
        }, { recorded, markSeen: ['call-seen#3f0e8b9a-1d2c-4e5f-8a9b-0c1d2e3f4a5b'] });
        expect(emitted).toHaveLength(2);
        expect(emitted[0].message).toMatchObject({ type: 'tool_call', name: 'shell' });
        // The window query materializes ids and timestamps only; the payload
        // is fetched once per surviving row — here just the eligible one.
        const payloadReads = recorded.filter(entry => entry.sql.startsWith('SELECT data'));
        expect(payloadReads).toHaveLength(1);
        expect(payloadReads[0]!.params).toEqual([partKey(2).message_id, partKey(2).ordinal]);
    });

    it('skips a seen call on its row call_id without parsing the part payload', async () => {
        const emitted: Emitted[] = [];
        const fetched: Array<{ message_id: string; ordinal: number }> = [];
        const reconciler = new OpencodeToolCallReconciler({
            rootSessionId: 'ses_root',
            attachedAtMs: ATTACHED_AT,
            isRuntimeBusy: () => false,
            onPair: pair => { recordPair(emitted, pair); return 'stored'; },
            databasePath: '/unused/opencode.db',
            openDatabase: async () => singleRootDb([{
                ...partKey(0),
                call_id: 'call-seen',
                time_created: IN_WINDOW,
                time_updated: IN_WINDOW + 100,
                data: '{{{ malformed'
            }], fetched),
            now: () => NOW
        });
        reconciler.markSeen('call-seen#3f0e8b9a-1d2c-4e5f-8a9b-0c1d2e3f4a5b');
        await reconciler.runOnce();
        expect(emitted).toEqual([]);
        // The seen check runs on the row's call_id, before the payload is
        // even read — a malformed payload must never reach the database's
        // payload branch, let alone JSON.parse.
        expect(fetched).toEqual([]);
        const malformedLogs = vi.mocked(logger.debug).mock.calls
            .filter(call => typeof call[0] === 'string' && call[0].includes('malformed'));
        expect(malformedLogs).toEqual([]);
    });

    it('falls back to the part id when the row call_id is null', async () => {
        const emitted: Emitted[] = [];
        const reconciler = new OpencodeToolCallReconciler({
            rootSessionId: 'ses_root',
            attachedAtMs: ATTACHED_AT,
            isRuntimeBusy: () => false,
            onPair: pair => { recordPair(emitted, pair); return 'stored'; },
            databasePath: '/unused/opencode.db',
            openDatabase: async () => singleRootDb([{
                ...partKey(0),
                call_id: null,
                time_created: IN_WINDOW,
                time_updated: IN_WINDOW + 100,
                data: JSON.stringify({
                    type: 'tool',
                    id: 'call-from-part',
                    name: 'shell',
                    state: { status: 'completed', input: { command: 'echo hi' } }
                })
            }]),
            now: () => NOW
        });
        await reconciler.runOnce();
        expect(emitted).toHaveLength(2);
        expect((emitted[0].message as ToolCallMessage).id).toMatch(/^call-from-part#/);
    });

    it('skips a null-call_id row whose part id was already shown over ACP, and still backfills an unseen one', async () => {
        const emitted: Emitted[] = [];
        const reconciler = new OpencodeToolCallReconciler({
            rootSessionId: 'ses_root',
            attachedAtMs: ATTACHED_AT,
            isRuntimeBusy: () => false,
            onPair: pair => { recordPair(emitted, pair); return 'stored'; },
            databasePath: '/unused/opencode.db',
            openDatabase: async () => singleRootDb([
                {
                    ...partKey(0),
                    call_id: null,
                    time_created: IN_WINDOW,
                    time_updated: IN_WINDOW + 100,
                    data: JSON.stringify({
                        type: 'tool',
                        id: 'call-shown',
                        name: 'shell',
                        state: { status: 'completed', input: { command: 'echo one' } }
                    })
                },
                {
                    ...partKey(1),
                    call_id: null,
                    time_created: IN_WINDOW + 200,
                    time_updated: IN_WINDOW + 300,
                    data: JSON.stringify({
                        type: 'tool',
                        id: 'call-unseen',
                        name: 'shell',
                        state: { status: 'completed', input: { command: 'echo two' } }
                    })
                }
            ]),
            now: () => NOW
        });
        reconciler.markSeen('call-shown');
        await reconciler.runOnce();
        // The fallback part id resolves before the live match, so the shown
        // occurrence consumes exactly one stored row: the shown part is not
        // re-sent as a second card, while the unseen part still backfills.
        expect(emitted).toHaveLength(2);
        expect((emitted[0].message as ToolCallMessage).id).toMatch(/^call-unseen#/);
    });

    it('matches one of two parts sharing a fallback id to the shown call and backfills the other', async () => {
        const emitted: Emitted[] = [];
        const reconciler = new OpencodeToolCallReconciler({
            rootSessionId: 'ses_root',
            attachedAtMs: ATTACHED_AT,
            isRuntimeBusy: () => false,
            onPair: pair => { recordPair(emitted, pair); return 'stored'; },
            databasePath: '/unused/opencode.db',
            openDatabase: async () => singleRootDb([
                {
                    ...partKey(0),
                    call_id: null,
                    time_created: NOW - 5_000,
                    time_updated: NOW - 4_000,
                    data: JSON.stringify({
                        type: 'tool',
                        id: 'call-shared',
                        name: 'shell',
                        state: { status: 'completed', input: { command: 'echo shown' } }
                    })
                },
                {
                    ...partKey(1),
                    call_id: null,
                    time_created: IN_WINDOW,
                    time_updated: IN_WINDOW + 100,
                    data: JSON.stringify({
                        type: 'tool',
                        id: 'call-shared',
                        name: 'shell',
                        state: { status: 'completed', input: { command: 'echo hidden' } }
                    })
                }
            ]),
            now: () => NOW
        });
        reconciler.markSeen('call-shared');
        await reconciler.runOnce();
        // The reused fallback id joins both rows into the live match, and one
        // occurrence is consumed one to one: the row nearest the shown call
        // is matched instead of re-sent, while the other is backfilled under
        // its own lifetime id.
        expect(emitted).toHaveLength(2);
        expect((emitted[0].message as ToolCallMessage).id).toMatch(/^call-shared#/);
        expect((emitted[0].message as ToolCallMessage).input).toEqual({ command: 'echo hidden' });
    });

    it('falls back to the row call_id when the stored part id is empty', async () => {
        const emitted: Emitted[] = [];
        const reconciler = new OpencodeToolCallReconciler({
            rootSessionId: 'ses_root',
            attachedAtMs: ATTACHED_AT,
            isRuntimeBusy: () => false,
            onPair: pair => { recordPair(emitted, pair); return 'stored'; },
            databasePath: '/unused/opencode.db',
            openDatabase: async () => singleRootDb([{
                ...partKey(0),
                call_id: 'call-from-row',
                time_created: IN_WINDOW,
                time_updated: IN_WINDOW + 100,
                data: JSON.stringify({
                    type: 'tool',
                    id: '',
                    name: 'shell',
                    state: { status: 'completed', input: { command: 'echo hi' } }
                })
            }]),
            now: () => NOW
        });
        await reconciler.runOnce();
        expect(emitted).toHaveLength(2);
        expect((emitted[0].message as ToolCallMessage).id).toMatch(/^call-from-row#/);
    });

    it('disables itself with one debug log when session_part does not exist', async () => {
        const emitted: Emitted[] = [];
        const openDatabase = vi.fn(async () => fakeDb({
            sessions: [['ses_root', null]],
            parts: [],
            withPartTable: false
        }));
        const reconciler = new OpencodeToolCallReconciler({
            rootSessionId: 'ses_root',
            attachedAtMs: ATTACHED_AT,
            isRuntimeBusy: () => false,
            onPair: pair => { recordPair(emitted, pair); return 'stored'; },
            databasePath: '/unused/opencode.db',
            openDatabase,
            now: () => NOW
        });
        await reconciler.start();
        // The timer was disarmed and further passes stay disabled quietly.
        await reconciler.runOnce();
        await reconciler.tickAfterPrompt();
        expect(emitted).toEqual([]);
        expect(openDatabase).toHaveBeenCalledTimes(1);
        expect(logger.debug).toHaveBeenCalledTimes(1);
        expect(vi.mocked(logger.debug).mock.calls[0][0]).toContain('session_part');
        reconciler.stop();
    });

    it('skips the pass when the native root session is not in session_v2', async () => {
        const emitted = await reconcile({
            sessions: [['ses_unrelated', null]],
            parts: [{ ...toolPart({ callId: 'call-any', timeCreated: IN_WINDOW, timeUpdated: IN_WINDOW + 100 }), sessionId: 'ses_unrelated' }]
        });
        expect(emitted).toEqual([]);
        expect(logger.debug).toHaveBeenCalledWith(
            expect.stringContaining('ses_root not found in session_v2')
        );
    });

    it('never ticks while a prompt turn is running', async () => {
        vi.useFakeTimers();
        try {
            const emitted: Emitted[] = [];
            let turnRunning = true;
            const reconciler = new OpencodeToolCallReconciler({
                rootSessionId: 'ses_root',
                attachedAtMs: ATTACHED_AT,
                isRuntimeBusy: () => turnRunning,
                onPair: pair => { recordPair(emitted, pair); return 'stored'; },
                databasePath: '/unused/opencode.db',
                openDatabase: async () => fakeDb({
                    sessions: [['ses_root', null]],
                    parts: [toolPart({ callId: 'call-tick', timeCreated: IN_WINDOW, timeUpdated: IN_WINDOW + 100 })]
                }),
                intervalMs: 5,
                now: () => NOW
            });
            await reconciler.start();
            await vi.advanceTimersByTimeAsync(30);
            expect(emitted).toEqual([]);

            turnRunning = false;
            await vi.advanceTimersByTimeAsync(20);
            expect(emitted).toHaveLength(2);
            reconciler.stop();
            await vi.advanceTimersByTimeAsync(30);
            expect(emitted).toHaveLength(2);
        } finally {
            vi.useRealTimers();
        }
    });

    it('emits once right after a prompt completes through tickAfterPrompt and stays silent mid-turn', async () => {
        const emitted: Emitted[] = [];
        let turnRunning = true;
        const reconciler = new OpencodeToolCallReconciler({
            rootSessionId: 'ses_root',
            attachedAtMs: ATTACHED_AT,
            isRuntimeBusy: () => turnRunning,
            onPair: pair => { recordPair(emitted, pair); return 'stored'; },
            databasePath: '/unused/opencode.db',
            openDatabase: async () => fakeDb({
                sessions: [['ses_root', null]],
                parts: [toolPart({ callId: 'call-post', timeCreated: IN_WINDOW, timeUpdated: IN_WINDOW + 100 })]
            }),
            intervalMs: 60_000,
            now: () => NOW
        });
        await reconciler.start();
        await reconciler.tickAfterPrompt();
        expect(emitted).toEqual([]);

        turnRunning = false;
        await reconciler.tickAfterPrompt();
        expect(emitted).toHaveLength(2);
        // Idempotent: the next prompt end emits nothing new.
        await reconciler.tickAfterPrompt();
        expect(emitted).toHaveLength(2);
        reconciler.stop();
    });

    it('emits nothing when the runtime becomes busy while a pass opens the database, and emits after it frees', async () => {
        const emitted: Emitted[] = [];
        let busy = false;
        let resolveOpen!: (db: ReconcilerDatabase) => void;
        const reconciler = new OpencodeToolCallReconciler({
            rootSessionId: 'ses_root',
            attachedAtMs: ATTACHED_AT,
            isRuntimeBusy: () => busy,
            onPair: pair => { recordPair(emitted, pair); return 'stored'; },
            databasePath: '/unused/opencode.db',
            openDatabase: () => new Promise<ReconcilerDatabase>(resolve => { resolveOpen = resolve; }),
            now: () => NOW
        });
        const passing = reconciler.runOnce();
        // A rewind reserves the runtime while the database open is awaiting.
        // The pass must recheck before publishing and stay silent.
        busy = true;
        resolveOpen(fakeDb({
            sessions: [['ses_root', null]],
            parts: [toolPart({ callId: 'call-rewound', timeCreated: IN_WINDOW, timeUpdated: IN_WINDOW + 100 })]
        }));
        expect(await passing).toBe(0);
        expect(emitted).toEqual([]);
        // After the runtime frees, the same eligible part is emitted.
        busy = false;
        await reconciler.runOnce();
        expect(emitted).toHaveLength(2);
        reconciler.stop();
    });

    it('stops the pass when the runtime becomes busy while a send is awaiting its ack', async () => {
        const emitted: Emitted[] = [];
        let busy = false;
        let busyFlipped = false;
        const reconciler = new OpencodeToolCallReconciler({
            rootSessionId: 'ses_root',
            attachedAtMs: ATTACHED_AT,
            isRuntimeBusy: () => busy,
            onPair: pair => {
                recordPair(emitted, pair);
                // A prompt starts while the first pair's acknowledgement is
                // awaited: the gate is busy by the time the send resolves.
                if (!busyFlipped) {
                    busy = true;
                    busyFlipped = true;
                }
                return 'stored';
            },
            databasePath: '/unused/opencode.db',
            openDatabase: async () => fakeDb({
                sessions: [['ses_root', null]],
                parts: [
                    toolPart({ callId: 'call-first', timeCreated: IN_WINDOW, timeUpdated: IN_WINDOW + 100 }),
                    toolPart({ callId: 'call-second', timeCreated: IN_WINDOW + 200, timeUpdated: IN_WINDOW + 300 })
                ]
            }),
            now: () => NOW
        });
        // Pass 1: the pair stores — both rows in one send, so a stop cannot
        // split it — but the runtime is busy by the time its ack resolves:
        // the pass stops and the second call is left unseen for the next pass.
        await reconciler.runOnce();
        expect(emitted).toHaveLength(2);
        expect(emitted[0].message).toMatchObject({ type: 'tool_call' });
        expect(emitted[1].message).toMatchObject({ type: 'tool_result' });

        // Pass 2 on the freed runtime: the first pair is confirmed stored
        // (not resent), and the second call's pair follows.
        busy = false;
        await reconciler.runOnce();
        expect(emitted).toHaveLength(4);
        expect(emitted[2].message).toMatchObject({ type: 'tool_call' });
        expect(emitted[3].message).toMatchObject({ type: 'tool_result' });
    });

    it('closes the database handle on stop and survives a lock error quietly', async () => {
        let closed = 0;
        const failing: ReconcilerDatabase = {
            // The table probe succeeds, so the handle is kept for the run;
            // every subsequent statement fails as if the db were locked.
            prepare: (sql: string) => {
                if (sql.includes('sqlite_master')) {
                    return { all: () => [], get: () => ({ name: 'session_part' }) };
                }
                throw new Error('database is locked');
            },
            close: () => {
                closed++;
            }
        };
        const emitted: Emitted[] = [];
        const reconciler = new OpencodeToolCallReconciler({
            rootSessionId: 'ses_root',
            attachedAtMs: ATTACHED_AT,
            isRuntimeBusy: () => false,
            onPair: pair => { recordPair(emitted, pair); return 'stored'; },
            databasePath: '/unused/opencode.db',
            openDatabase: async () => failing,
            now: () => NOW
        });
        await reconciler.start();
        await expect(reconciler.runOnce()).resolves.toBe(0);
        reconciler.stop();
        expect(closed).toBe(1);
        expect(emitted).toEqual([]);
    });

    it('closes a handle whose open was still in flight when stop() lands, and arms nothing', async () => {
        let resolveOpen!: (db: ReconcilerDatabase) => void;
        let closed = 0;
        const lateDb: ReconcilerDatabase = {
            prepare: (sql: string) => sql.includes('sqlite_master')
                ? { all: () => [], get: () => ({ name: 'session_part' }) }
                : { all: () => [], get: () => undefined },
            close: () => {
                closed++;
            }
        };
        const openDatabase = vi.fn(() => new Promise<ReconcilerDatabase>(resolve => {
            resolveOpen = resolve;
        }));
        const emitted: Emitted[] = [];
        const reconciler = new OpencodeToolCallReconciler({
            rootSessionId: 'ses_root',
            attachedAtMs: ATTACHED_AT,
            isRuntimeBusy: () => false,
            onPair: pair => { recordPair(emitted, pair); return 'stored'; },
            databasePath: '/unused/opencode.db',
            openDatabase,
            now: () => NOW
        });
        const starting = reconciler.start();
        // stop() lands inside the openDatabase await.
        reconciler.stop();
        resolveOpen(lateDb);
        await starting;
        // The late handle is closed and never stored; a second stop must not
        // double-close it.
        expect(closed).toBe(1);
        expect(emitted).toEqual([]);
        reconciler.stop();
        expect(closed).toBe(1);
    });

    it('emits nothing when a pass is stopped while its database open is in flight', async () => {
        let resolveOpen!: (db: ReconcilerDatabase) => void;
        let closed = 0;
        const openDatabase = vi.fn(() => new Promise<ReconcilerDatabase>(resolve => {
            resolveOpen = resolve;
        }));
        const emitted: Emitted[] = [];
        const reconciler = new OpencodeToolCallReconciler({
            rootSessionId: 'ses_root',
            attachedAtMs: ATTACHED_AT,
            isRuntimeBusy: () => false,
            onPair: pair => { recordPair(emitted, pair); return 'stored'; },
            databasePath: '/unused/opencode.db',
            openDatabase,
            now: () => NOW
        });
        const passing = reconciler.runOnce();
        // stop() lands inside the openDatabase await of the lazy open.
        reconciler.stop();
        const late = fakeDb({
            sessions: [['ses_root', null]],
            parts: [toolPart({ callId: 'call-late', timeCreated: IN_WINDOW, timeUpdated: IN_WINDOW + 100 })]
        });
        resolveOpen({ ...late, close: () => { closed++; } });
        expect(await passing).toBe(0);
        expect(emitted).toEqual([]);
        expect(closed).toBe(1);
    });

    it('resolves the database path exactly like the storage scanner (XDG_DATA_HOME, then opencode/opencode.db)', async () => {
        const previousXdg = process.env.XDG_DATA_HOME;
        const previousDb = process.env.OPENCODE_DB;
        try {
            delete process.env.OPENCODE_DB;
            process.env.XDG_DATA_HOME = '/custom-xdg';
            expect(resolveOpencodeDatabasePath()).toBe(join('/custom-xdg', 'opencode', 'opencode.db'));
            delete process.env.XDG_DATA_HOME;
            expect(resolveOpencodeDatabasePath()).toBe(join(homedir(), '.local', 'share', 'opencode', 'opencode.db'));
        } finally {
            if (previousXdg === undefined) delete process.env.XDG_DATA_HOME;
            else process.env.XDG_DATA_HOME = previousXdg;
            if (previousDb === undefined) delete process.env.OPENCODE_DB;
            else process.env.OPENCODE_DB = previousDb;
        }
    });

    it('honors OPENCODE_DB: absolute as is, relative against the data dir, :memory: as null', () => {
        const previousXdg = process.env.XDG_DATA_HOME;
        const previousDb = process.env.OPENCODE_DB;
        try {
            process.env.XDG_DATA_HOME = '/custom-xdg';
            process.env.OPENCODE_DB = '/custom/opencode.db';
            expect(resolveOpencodeDatabasePath()).toBe('/custom/opencode.db');
            process.env.OPENCODE_DB = 'custom.db';
            expect(resolveOpencodeDatabasePath()).toBe(join('/custom-xdg', 'opencode', 'custom.db'));
            process.env.OPENCODE_DB = ':memory:';
            expect(resolveOpencodeDatabasePath()).toBeNull();
        } finally {
            if (previousXdg === undefined) delete process.env.XDG_DATA_HOME;
            else process.env.XDG_DATA_HOME = previousXdg;
            if (previousDb === undefined) delete process.env.OPENCODE_DB;
            else process.env.OPENCODE_DB = previousDb;
        }
    });

    it('disables backfill with one debug log when OPENCODE_DB is :memory:', async () => {
        const previousDb = process.env.OPENCODE_DB;
        process.env.OPENCODE_DB = ':memory:';
        try {
            const emitted: Emitted[] = [];
            const openDatabase = vi.fn(async () => fakeDb({ sessions: [['ses_root', null]], parts: [] }));
            const reconciler = new OpencodeToolCallReconciler({
                rootSessionId: 'ses_root',
                attachedAtMs: ATTACHED_AT,
                isRuntimeBusy: () => false,
                onPair: pair => { recordPair(emitted, pair); return 'stored'; },
                openDatabase,
                now: () => NOW
            });
            await reconciler.start();
            expect(openDatabase).not.toHaveBeenCalled();
            expect(emitted).toEqual([]);
            expect(logger.debug).toHaveBeenCalledTimes(1);
            expect(vi.mocked(logger.debug).mock.calls[0][0]).toContain(':memory:');
            // Later passes stay disabled quietly — no second log, no open.
            await reconciler.runOnce();
            await reconciler.tickAfterPrompt();
            expect(openDatabase).not.toHaveBeenCalled();
            expect(logger.debug).toHaveBeenCalledTimes(1);
            reconciler.stop();
        } finally {
            if (previousDb === undefined) delete process.env.OPENCODE_DB;
            else process.env.OPENCODE_DB = previousDb;
        }
    });

    it('resends a deferred call under the same lifetime id and stops once the hub acks it stored', async () => {
        const emitted: Emitted[] = [];
        let hubStores = false;
        const reconciler = new OpencodeToolCallReconciler({
            rootSessionId: 'ses_root',
            attachedAtMs: ATTACHED_AT,
            isRuntimeBusy: () => false,
            onPair: pair => {
                recordPair(emitted, pair);
                return hubStores ? 'stored' : 'deferred';
            },
            databasePath: '/unused/opencode.db',
            openDatabase: async () => fakeDb({
                sessions: [['ses_root', null]],
                parts: [toolPart({ callId: 'call-fenced', timeCreated: IN_WINDOW, timeUpdated: IN_WINDOW + 100 })]
            }),
            now: () => NOW
        });
        // Pass 1: the hub's rewind fence defers the pair; the call stays
        // unseen.
        await reconciler.runOnce();
        expect(emitted).toHaveLength(2);
        expect(emitted[0].message).toMatchObject({ type: 'tool_call' });
        expect(emitted[1].message).toMatchObject({ type: 'tool_result' });

        // Pass 2: the rewind settled and the hub stores. The resend carries
        // the SAME lifetime id and local ids, so the hub returns the rows it
        // already holds for a copy that was stored anyway (its acknowledgement
        // was lost) instead of appending duplicates.
        hubStores = true;
        await reconciler.runOnce();
        expect(emitted).toHaveLength(4);
        const callId = (emitted[0].message as ToolCallMessage).id;
        expect(emitted[2].message).toMatchObject({ type: 'tool_call', id: callId });
        expect(emitted[3].message).toMatchObject({ type: 'tool_result', id: callId });
        expect(emitted[2].localId).toBe(emitted[0].localId);
        expect(emitted[3].localId).toBe(emitted[1].localId);

        // Pass 3: the pair confirmed stored — the call counts as seen.
        await reconciler.runOnce();
        expect(emitted).toHaveLength(4);
    });

    it('resends a pair whose acknowledgement was lost under the same local ids and stops once stored', async () => {
        let now = NOW;
        const emitted: Emitted[] = [];
        let pairAckLost = true;
        const reconciler = new OpencodeToolCallReconciler({
            rootSessionId: 'ses_root',
            attachedAtMs: ATTACHED_AT,
            isRuntimeBusy: () => false,
            onPair: pair => {
                recordPair(emitted, pair);
                if (pairAckLost) {
                    pairAckLost = false;
                    return 'unconfirmed';
                }
                return 'stored';
            },
            databasePath: '/unused/opencode.db',
            openDatabase: async () => fakeDb({
                sessions: [['ses_root', null]],
                parts: [toolPart({ callId: 'call-lost-ack', timeCreated: IN_WINDOW, timeUpdated: IN_WINDOW + 100 })]
            }),
            now: () => now
        });
        // Pass 1: the pair's acknowledgement is lost. The call stays unseen,
        // so the next pass resends it.
        await reconciler.runOnce();
        expect(emitted).toHaveLength(2);
        const lifetimeId = (emitted[0].message as ToolCallMessage).id;
        expect(lifetimeId).toMatch(/^call-lost-ack#/);
        expect(emitted[0].localId).toBe(`opencode-backfill:${lifetimeId}:call`);
        expect(emitted[1].localId).toBe(`opencode-backfill:${lifetimeId}:result`);

        // Pass 2: after the unconfirmed pair's backoff expires, the resend
        // carries the SAME lifetime id and local ids, so the hub returns the
        // rows it already holds instead of duplicating them.
        now += 5_000;
        await reconciler.runOnce();
        expect(emitted).toHaveLength(4);
        expect((emitted[2].message as ToolCallMessage).id).toBe(lifetimeId);
        expect(emitted[2].localId).toBe(emitted[0].localId);
        expect(emitted[3].localId).toBe(emitted[1].localId);

        // Pass 3: the pair confirmed stored — the call counts as seen.
        await reconciler.runOnce();
        expect(emitted).toHaveLength(4);
    });

    it('backs an unconfirmed call off exponentially, acknowledges the sent local ids once, and never abandons it', async () => {
        let now = NOW;
        const emitted: Emitted[] = [];
        const acknowledged: string[][] = [];
        const reconciler = new OpencodeToolCallReconciler({
            rootSessionId: 'ses_root',
            attachedAtMs: ATTACHED_AT,
            isRuntimeBusy: () => false,
            // A hub predating the acknowledgement: every pair send reaches
            // the socket but is never acknowledged.
            onPair: pair => {
                recordPair(emitted, pair);
                return 'unconfirmed';
            },
            onAcknowledgeSentLocalIds: localIds => { acknowledged.push(localIds); },
            databasePath: '/unused/opencode.db',
            openDatabase: async () => fakeDb({
                sessions: [['ses_root', null]],
                parts: [toolPart({ callId: 'call-no-ack', timeCreated: IN_WINDOW, timeUpdated: IN_WINDOW + 100 })]
            }),
            now: () => now
        });
        // Pass 1: the pair send is unconfirmed (#1) — the call backs off 5 s.
        await reconciler.runOnce();
        expect(emitted).toHaveLength(2);
        expect(acknowledged).toHaveLength(0);
        const lifetimeId = (emitted[0].message as ToolCallMessage).id;

        // Inside the backoff window: nothing is sent.
        await reconciler.runOnce();
        expect(emitted).toHaveLength(2);

        // After 5 s: resent under the same local ids (#2), backoff grows to
        // 10 s.
        now += 5_000;
        await reconciler.runOnce();
        expect(emitted).toHaveLength(4);
        expect(emitted[2].localId).toBe(emitted[0].localId);
        expect(emitted[3].localId).toBe(emitted[1].localId);

        // After 10 s more: #3 — the pair's local ids are acknowledged as
        // consumed exactly once (a hub without the acknowledgement stored
        // them un-invoked); the call itself stays unseen.
        now += 10_000;
        await reconciler.runOnce();
        expect(emitted).toHaveLength(6);
        expect(acknowledged).toEqual([[
            `opencode-backfill:${lifetimeId}:call`,
            `opencode-backfill:${lifetimeId}:result`
        ]]);

        // Still eligible for the run's lifetime: the 20 s backoff expires
        // and the pair is resent (#4) without a second acknowledgement.
        now += 20_000;
        await reconciler.runOnce();
        expect(emitted).toHaveLength(8);
        expect(acknowledged).toHaveLength(1);

        // And again after the 40 s backoff (#5): never marked seen.
        now += 40_000;
        await reconciler.runOnce();
        expect(emitted).toHaveLength(10);
        expect(acknowledged).toHaveLength(1);
    });

    it('does not advance the backoff on deferred sends', async () => {
        let now = NOW;
        const emitted: Emitted[] = [];
        const acknowledged: string[][] = [];
        // Three deferred sends (the hub's rewind fence), then four
        // unconfirmed ones: the backoff survives the deferrals untouched and
        // the call is never abandoned.
        const outcomes: BackfillSendOutcome[] = [
            'deferred', 'deferred', 'deferred',
            'unconfirmed', 'unconfirmed', 'unconfirmed', 'unconfirmed'
        ];
        let index = 0;
        const reconciler = new OpencodeToolCallReconciler({
            rootSessionId: 'ses_root',
            attachedAtMs: ATTACHED_AT,
            isRuntimeBusy: () => false,
            onPair: pair => {
                recordPair(emitted, pair);
                return outcomes[index++] ?? 'stored';
            },
            onAcknowledgeSentLocalIds: localIds => { acknowledged.push(localIds); },
            databasePath: '/unused/opencode.db',
            openDatabase: async () => fakeDb({
                sessions: [['ses_root', null]],
                parts: [toolPart({ callId: 'call-deferred', timeCreated: IN_WINDOW, timeUpdated: IN_WINDOW + 100 })]
            }),
            now: () => now
        });
        // The deferrals leave the call unseen with no backoff pending: every
        // pass resends it right away.
        for (let pass = 0; pass < 3; pass++) await reconciler.runOnce();
        expect(emitted).toHaveLength(6);
        expect(acknowledged).toHaveLength(0);
        // The first unconfirmed send backs off 5 s from NOW.
        await reconciler.runOnce();
        expect(emitted).toHaveLength(8);
        // Inside the window: nothing is sent.
        await reconciler.runOnce();
        expect(emitted).toHaveLength(8);
        // After 5 s: #2 → 10 s. After 10 s more: #3 — acknowledged once.
        now += 5_000;
        await reconciler.runOnce();
        expect(emitted).toHaveLength(10);
        now += 10_000;
        await reconciler.runOnce();
        expect(emitted).toHaveLength(12);
        expect(acknowledged).toHaveLength(1);
        // Still eligible after the 20 s backoff: never abandoned.
        now += 20_000;
        await reconciler.runOnce();
        expect(emitted).toHaveLength(14);
        expect(acknowledged).toHaveLength(1);
    });

    it('stores a call whose sends were deferred by a disconnected client once the connection returns', async () => {
        const emitted: Emitted[] = [];
        const acknowledged: string[][] = [];
        // Hub restart: every send during the outage is reported deferred
        // (the client never reached the hub), so none of them advance the
        // resend backoff. The first pass after the connection returns
        // stores the pair.
        let disconnected = true;
        const reconciler = new OpencodeToolCallReconciler({
            rootSessionId: 'ses_root',
            attachedAtMs: ATTACHED_AT,
            isRuntimeBusy: () => false,
            onPair: pair => {
                recordPair(emitted, pair);
                return disconnected ? 'deferred' : 'stored';
            },
            onAcknowledgeSentLocalIds: localIds => { acknowledged.push(localIds); },
            databasePath: '/unused/opencode.db',
            openDatabase: async () => fakeDb({
                sessions: [['ses_root', null]],
                parts: [toolPart({ callId: 'call-reconnect', timeCreated: IN_WINDOW, timeUpdated: IN_WINDOW + 100 })]
            }),
            now: () => NOW
        });
        // Passes 1-3: the outage defers each pair send. Nothing is
        // acknowledged and the call stays unseen.
        for (let pass = 0; pass < 3; pass++) await reconciler.runOnce();
        expect(emitted).toHaveLength(6);
        expect(acknowledged).toHaveLength(0);
        // The connection is back: the resend carries the same lifetime id and
        // local ids, stores the pair, and the call counts as seen.
        disconnected = false;
        await reconciler.runOnce();
        expect(emitted).toHaveLength(8);
        const lifetimeId = (emitted[0].message as ToolCallMessage).id;
        expect(emitted[6].message).toMatchObject({ type: 'tool_call', id: lifetimeId });
        expect(emitted[7].message).toMatchObject({ type: 'tool_result', id: lifetimeId });
        // The resend reuses both local ids from the outage passes.
        expect(emitted[6].localId).toBe(emitted[0].localId);
        expect(emitted[7].localId).toBe(emitted[1].localId);
        // Marked seen: no further sends.
        await reconciler.runOnce();
        expect(emitted).toHaveLength(8);
    });

    it('re-checks eligibility against the payload row version before emitting', async () => {
        // The metadata row read says "running, old": its aged time_updated
        // passes the terminal-age prefilter. By the payload read the second
        // OpenCode process completed the part just now. Emitting on the
        // prefilter alone would judge eligibility by a row version that no
        // longer exists and stamp the result with the older creation time,
        // placing it ahead of intervening messages.
        let now = NOW;
        const emitted: Emitted[] = [];
        const fixture: DbFixture = {
            sessions: [['ses_root', null]],
            parts: [{
                ...toolPart({ callId: 'call-raced', timeCreated: IN_WINDOW, timeUpdated: NOW - 60_000 }),
                payload: { timeCreated: IN_WINDOW + 50_000, timeUpdated: NOW - 500 }
            }]
        };
        const reconciler = new OpencodeToolCallReconciler({
            rootSessionId: 'ses_root',
            attachedAtMs: ATTACHED_AT,
            isRuntimeBusy: () => false,
            onPair: pair => { recordPair(emitted, pair); return 'stored'; },
            databasePath: '/unused/opencode.db',
            openDatabase: async () => fakeDb(fixture),
            now: () => now
        });
        // The payload's own completion is younger than the terminal-age
        // margin: not emitted this pass.
        await reconciler.runOnce();
        expect(emitted).toEqual([]);

        // Once the payload row ages past the ACP race margin, the same row
        // is emitted under the payload row's own timestamps.
        now = NOW + 3_000;
        await reconciler.runOnce();
        expect(emitted).toHaveLength(2);
        expect(emitted[0].createdAt).toBe(IN_WINDOW + 50_000);
        expect(emitted[1].createdAt).toBe(NOW - 500);
    });
});

/**
 * The fake-database suite above pins behavior but not the actual SQL. This
 * test drives the real module + a real sqlite file inside a `bun` subprocess
 * (bun:sqlite only resolves under the Bun runtime; see
 * modules/common/opencodeSessions.test.ts for the same pattern), with a
 * schema mirroring OpenCode v2.5.1's own `session_v2` / `session_part`
 * migration.
 */
describe('OpencodeToolCallReconciler against a real sqlite file', () => {
    it('reads root parts with the real schema and skips descendant and out-of-scope rows', () => {
        const dir = mkdtempSync(join(tmpdir(), 'opencode-tool-reconciler-'));
        const databasePath = join(dir, 'opencode.db');
        writeFileSync(databasePath, '');
        const runner = `
        import { Database } from 'bun:sqlite';
        import { OpencodeToolCallReconciler } from '${new URL('./opencodeToolCallReconciler', import.meta.url).href}';
        const db = new Database(${JSON.stringify(databasePath)});
        db.exec(\`
            CREATE TABLE session_v2 (id TEXT PRIMARY KEY, parent_id TEXT);
            CREATE TABLE session_part (
                message_id TEXT NOT NULL,
                session_id TEXT NOT NULL,
                ordinal INTEGER NOT NULL,
                type TEXT NOT NULL,
                call_id TEXT,
                time_created INTEGER NOT NULL,
                time_updated INTEGER NOT NULL,
                data TEXT NOT NULL,
                CONSTRAINT session_part_pk PRIMARY KEY(message_id, ordinal)
            );
        \`);
        const attachedAt = 100000, inWindow = 110000, now = 200000;
        const insert = db.query('INSERT INTO session_v2 (id, parent_id) VALUES (?, ?)');
        insert.run('ses_root', null);
        insert.run('ses_child1', 'ses_root');
        insert.run('ses_other', null);
        const insertPart = db.query('INSERT INTO session_part (message_id, session_id, ordinal, type, call_id, time_created, time_updated, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
        const part = (msg, session, ordinal, callId, created, updated, status) => insertPart.run(
            msg, session, ordinal, 'tool', callId, created, updated,
            JSON.stringify({ type: 'tool', id: callId, name: 'shell', executed: false,
                state: { status, input: { command: 'echo hi' }, metadata: {}, ...(status === 'completed' ? { content: [{ type: 'text', text: 'out' }] } : {}) },
                time: { created } })
        );
        part('m1', 'ses_root', 0, 'call-root', inWindow, inWindow + 10, 'completed');
        part('m2', 'ses_child1', 0, 'call-child', inWindow + 20, inWindow + 30, 'completed');
        part('m3', 'ses_other', 0, 'call-other', inWindow, inWindow + 10, 'completed');
        part('m4', 'ses_root', 1, 'call-old', attachedAt - 5000, attachedAt - 4000, 'completed');
        part('m5', 'ses_root', 2, 'call-pending', inWindow, inWindow + 10, 'running');
        const emitted = [];
        const reconciler = new OpencodeToolCallReconciler({
            rootSessionId: 'ses_root',
            attachedAtMs: attachedAt,
            isRuntimeBusy: () => false,
            onPair: (pair) => { emitted.push({ type: pair.call.type, id: pair.call.id, createdAt: pair.callCreatedAt }); emitted.push({ type: pair.result.type, id: pair.result.id, createdAt: pair.resultCreatedAt }); return 'stored'; },
            databasePath: ${JSON.stringify(databasePath)},
            now: () => now
        });
        const first = await reconciler.runOnce();
        const second = await reconciler.runOnce();
        console.log(JSON.stringify({ first, second, emitted }));
        db.close();
        `;
        const result = spawnSync('bun', ['-e', runner], {
            cwd: import.meta.dirname,
            encoding: 'utf-8',
            env: process.env
        });
        expect(result.status, result.stderr).toBe(0);
        const output = JSON.parse(result.stdout.trim().split('\n').filter(Boolean).pop()!) as {
            first: number;
            second: number;
            emitted: Array<{ type: string; id: string; createdAt: number }>;
        };
        // The root call is emitted as call + result; the descendant session's
        // call, the unrelated session's call, the pre-attach part and the
        // non-terminal part are all skipped.
        expect(output.first).toBe(1);
        // Idempotent: the second pass re-reads the same rows and emits nothing.
        expect(output.second).toBe(0);
        expect(output.emitted.map(entry => entry.type)).toEqual(['tool_call', 'tool_result']);
        expect(output.emitted[0].id).toMatch(/^call-root#[0-9a-f-]{36}$/);
        expect(output.emitted[0].createdAt).toBe(110000);
        expect(output.emitted[1].createdAt).toBe(110010);
    });
});
