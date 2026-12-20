import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { asString, isObject } from '@hapi/protocol';
import { logger } from '@/ui/logger';
import { canonicalizeDiffToolInput } from '@/agent/utils';
import type { AgentMessage } from '@/agent/types';
import { formatToolCallLifetimeId, parseToolCallLifetimeId } from '@/agent/backends/acp/toolCallLifetimes';
import { normalizeAcpToolContent, resolveToolResultOutput } from '@/agent/backends/acp/AcpMessageHandler';

/**
 * Backfills tool calls that OpenCode executed and recorded in its own v2
 * storage but that never reached HAPI over the ACP connection — for example
 * calls executed by a second OpenCode process driving the same native
 * session. HAPI's only live input is the stdio JSON-RPC connection to its own
 * `opencode acp` child, so another process's `session_part` rows are invisible
 * to the ACP path; this reconciler reads them read-only and re-emits each
 * missing call through the launcher's normal agent-message emitter, so the
 * hub stores exactly the shapes a live ACP card would have produced.
 *
 * Scope is deliberately narrow:
 * - only the v2 sqlite layout (`session_v2` / `session_part`); v1 storage is
 *   out of scope, and a missing `session_part` table disables the reconciler;
 * - only parts created at or after the moment this launcher run attached to
 *   the native session (older parts predate this run — the hub may already
 *   hold them);
 * - only terminal parts (`state.status` completed/error) whose
 *   `time_updated` is at least TERMINAL_AGE_MS old, so HAPI's own in-flight
 *   ACP delivery always wins the race for a call it is about to show;
 * - calls whose id the ACP path already showed in this run are skipped via an
 *   in-memory dedupe set (`markSeen`, fed by the launcher for every tool
 *   event it emits).
 *
 * Emitted messages are marked backfill messages carrying a stable local id
 * derived from the call's lifetime id: the hub fences them while an OpenCode
 * rewind is pending, acknowledges each send as stored or deferred, and stores
 * each (session, localId) pair once — so a resend of a send whose
 * acknowledgement was lost returns the row the hub already holds instead of
 * appending a duplicate. A call counts as seen only once both of its sends
 * are acked stored; a deferred send leaves it unseen so a later pass resends
 * the pair under the same lifetime id. A hub that never acknowledges (one
 * predating the acknowledgement) gets a bounded retry: after
 * MAX_UNCONFIRMED_BACKFILL_SENDS unconfirmed sends the call is marked seen
 * anyway and the sent local ids go to `onAbandon`, which acknowledges them so
 * a hub that stored them without acking still shows them.
 *
 * Every failure (locked database, malformed JSON, missing columns) is logged
 * at debug and skipped — nothing is ever thrown into the launcher.
 */

/** How often the reconciler polls OpenCode storage while attached. */
const TICK_INTERVAL_MS = 5_000;

/**
 * How many unconfirmed sends (reached the hub socket, no acknowledgement) one
 * backfilled call gets before it is abandoned: enough to ride out transient
 * ack losses and a hub restart, bounded so a hub that never acknowledges —
 * one predating the acknowledgement — cannot be re-sent every tick forever.
 */
const MAX_UNCONFIRMED_BACKFILL_SENDS = 3;

/**
 * What one backfilled send resolved to: 'stored' (the hub durably holds the
 * row), 'deferred' (nothing reached the hub — its rewind fence owns the
 * transcript, or the client had no connection; retry, never count toward the
 * abandon budget) or 'unconfirmed' (the send went out on a connected socket
 * but its acknowledgement timed out or was malformed).
 */
export type BackfillSendOutcome = 'stored' | 'deferred' | 'unconfirmed';

/**
 * The stable hub local id of one backfilled send: derived from the call's
 * lifetime id, so every resend of the same send carries the same id and the
 * hub returns the row it already stored for the pair instead of appending a
 * duplicate.
 */
function backfillLocalId(lifetimeId: string, kind: 'call' | 'result'): string {
    return `opencode-backfill:${lifetimeId}:${kind}`;
}

/** A terminal part must be at least this old so a live ACP card wins the race. */
const TERMINAL_AGE_MS = 3_000;

/** `state.status` values that mean the call has finished (successfully or not). */
const TERMINAL_PART_STATUSES = new Set(['completed', 'error']);

/**
 * The OpenCode v2 sqlite database path. Mirrors how OpenCode itself resolves
 * it: `OPENCODE_DB` when set — absolute used as is, relative joined to the
 * data dir, `:memory:` meaning no file (null here) — otherwise the storage
 * scanner's path (`XDG_DATA_HOME` or `~/.local/share`, then
 * `opencode/opencode.db`). Kept as a local mirror because the scanner
 * statically imports `bun:sqlite`, which only resolves under the Bun runtime,
 * while this module is imported by the remote launcher whose unit tests run
 * on node. Deliberately skips OpenCode's non-stable channel-suffixed database
 * name and leaves the local-mode storage scanner untouched.
 */
export function resolveOpencodeDatabasePath(): string | null {
    const base = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
    const override = process.env.OPENCODE_DB;
    if (override !== undefined) {
        if (override === ':memory:') return null;
        return isAbsolute(override) ? override : join(base, 'opencode', override);
    }
    return join(base, 'opencode', 'opencode.db');
}

/** The slice of Bun's sqlite `Database` the reconciler needs. */
export type ReconcilerDatabase = {
    prepare(sql: string): {
        all: (...params: unknown[]) => unknown[];
        get: (...params: unknown[]) => unknown;
    };
    close(): void;
};

export type OpencodeSqliteOpener = (databasePath: string) => Promise<ReconcilerDatabase | null>;

/**
 * Production opener: the same read-only sqlite access the storage scanner
 * uses (`new Database(path, { readonly: true })`). Lazy like
 * opencodeSessions.ts, because `bun:sqlite` is only resolvable under the Bun
 * runtime; tests inject a fake opener instead. A missing/unopenable database
 * resolves to null and is retried on later ticks.
 */
const defaultSqliteOpener: OpencodeSqliteOpener = async (databasePath) => {
    const { Database } = await import('bun:sqlite');
    return new Database(databasePath, { readonly: true }) as unknown as ReconcilerDatabase;
};

export type OpencodeToolCallReconcilerOptions = {
    /** The launcher's native root session (the ACP session id). */
    rootSessionId: string;
    /** Epoch ms of the moment this launcher run attached to the session. */
    attachedAtMs: number;
    /**
     * True while the runtime is not free: a prompt turn is running, or the
     * runtime gate is blocked (a rewind owns the transcript, or a
     * post-rewind reconnect is pending). Ticks and passes are skipped then.
     */
    isRuntimeBusy: () => boolean;
    /**
     * Emitter for each backfilled message: a `tool_call` followed by its
     * `tool_result`, shaped exactly like the ACP path's agent messages.
     * `createdAt` is the epoch ms the hub should stamp the row with and
     * `localId` the resend key the hub dedupes on. The returned outcome says
     * how the send resolved: 'deferred' or 'unconfirmed' keeps the call
     * unseen so a later pass resends it under the same lifetime id and local
     * id; 'unconfirmed' also counts toward the abandon budget.
     */
    onMessage: (message: AgentMessage, createdAt: number, localId: string) => BackfillSendOutcome | Promise<BackfillSendOutcome>;
    /**
     * Called once when a call's sends exhaust the bounded retry budget —
     * MAX_UNCONFIRMED_BACKFILL_SENDS unconfirmed sends against a hub that
     * never acknowledges. The reconciler has marked the call seen and stopped
     * resending it; the local ids it sent (in send order) are handed over so
     * the caller can acknowledge them: a hub that stored them without acking
     * still shows them, and a hub that acks them stored ignores the
     * acknowledgement for rows it already holds invoked.
     */
    onAbandon?: (localIds: string[]) => void;
    /** Defaults to `resolveOpencodeDatabasePath()`. */
    databasePath?: string;
    /** Defaults to the read-only bun:sqlite opener. */
    openDatabase?: OpencodeSqliteOpener;
    /** Defaults to 5 s. */
    intervalMs?: number;
    /** Defaults to 3 s. */
    terminalAgeMs?: number;
    /** Epoch-ms clock; defaults to `Date.now`. */
    now?: () => number;
};

type SessionRow = {
    id?: unknown;
    parent_id?: unknown;
};

type ToolPartRow = {
    message_id?: unknown;
    ordinal?: unknown;
    call_id?: unknown;
    time_created?: unknown;
    time_updated?: unknown;
};

/** A part's stored payload together with the row's current key columns. */
type ToolPartPayload = {
    data: string;
    timeCreated: number;
    timeUpdated: number;
    callId: string | null;
};

/** Retry state of one backfilled call, kept across passes until it is
 *  confirmed seen or abandoned. */
type BackfillCallState = {
    /** Stable id of the call's lifetime: every resend reuses it. */
    lifetimeId: string;
    /** Unconfirmed sends so far. Deferred sends never count (a rewind ends);
     *  a stored send ends the sequence. */
    unconfirmedAttempts: number;
    /** Local ids actually sent for this call (unique, in send order) — what
     *  an abandon acknowledges. A resend repeats an id already in here. */
    sentLocalIds: Set<string>;
};

/**
 * Wraps a tool part's stored content blocks as the ACP content array the
 * agent would have sent (OpenCode wraps part text blocks as
 * `{type:'content', content:{type:'text', …}}`); other blocks pass through
 * for the normalizer's fallback rules. Null when the part carries no array.
 */
function partContentToAcpBlocks(content: unknown): unknown[] | null {
    if (!Array.isArray(content)) return null;
    return content.map(block => {
        if (isObject(block) && block.type === 'text' && typeof block.text === 'string') {
            return { type: 'content', content: { type: 'text', text: block.text } };
        }
        return block;
    });
}

/**
 * The `tool_result` output a live ACP card for this part would carry, using
 * HAPI's own resolution over the rawOutput/content pair the OpenCode ACP
 * adapter builds from this same part (`{metadata?, error?}` next to the
 * content blocks). With neither field present there is no rawOutput at all,
 * so the content itself is resolved — an empty `tool_result` would hide the
 * output of exactly the calls this backfill exists to recover.
 */
function reconciledToolResultOutput(state: Record<string, unknown>): unknown {
    const rawOutput: Record<string, unknown> = {};
    if (state.metadata !== undefined) rawOutput.metadata = state.metadata;
    if (state.error !== undefined) rawOutput.error = state.error;
    const content = partContentToAcpBlocks(state.content);
    return resolveToolResultOutput(Object.keys(rawOutput).length > 0 ? rawOutput : undefined, content);
}

export class OpencodeToolCallReconciler {
    private readonly options: OpencodeToolCallReconcilerOptions;
    /** Null when `OPENCODE_DB=:memory:` — there is no file to reconcile. */
    private readonly databasePath: string | null;
    private readonly intervalMs: number;
    private readonly terminalAgeMs: number;

    private db: ReconcilerDatabase | null = null;
    private timer: ReturnType<typeof setInterval> | null = null;
    /** Permanently out (e.g. no `session_part` table): never retried. */
    private disabled = false;
    private stopped = false;
    /** Guards against overlapping passes while a pass awaits. */
    private running = false;
    private openFailureLogged = false;
    private missingRootLogged = false;

    /**
     * Native tool call ids HAPI has already shown in this run — filled from
     * every tool event the ACP path emits (see `markSeen`) and from every
     * call whose sends the hub acked as stored, under the session-scoped
     * spelling `seenKey` produces.
     */
    private readonly seenNativeCallIds = new Set<string>();

    /**
     * Retry state of each emitted call, keyed like `seenNativeCallIds`. A
     * retry after a deferred or unconfirmed send reuses the same lifetime id
     * and local ids, so the hub returns the rows it already holds instead of
     * adding a second card; removed when the call is confirmed seen or
     * abandoned.
     */
    private readonly backfillCalls = new Map<string, BackfillCallState>();

    constructor(options: OpencodeToolCallReconcilerOptions) {
        this.options = options;
        this.databasePath = options.databasePath ?? resolveOpencodeDatabasePath();
        this.intervalMs = options.intervalMs ?? TICK_INTERVAL_MS;
        this.terminalAgeMs = options.terminalAgeMs ?? TERMINAL_AGE_MS;
    }

    /**
     * Records that the ACP path showed the tool event `agentMessageId`. The
     * ACP path stores lifetime ids `<agentToolCallId>#<uuid>`; the native id
     * is recovered with `parseToolCallLifetimeId`, with the bare id kept for
     * pre-lifetime shapes.
     */
    markSeen(agentMessageId: string): void {
        this.seenNativeCallIds.add(parseToolCallLifetimeId(agentMessageId) ?? agentMessageId);
    }

    /** Opens the database read-only and arms the poll timer. */
    async start(): Promise<void> {
        if (this.stopped || this.disabled) return;
        await this.openAndProbe();
        if (this.stopped || this.disabled) return;
        this.timer = setInterval(() => {
            if (this.stopped || this.disabled || this.running) return;
            if (this.options.isRuntimeBusy()) return;
            void this.runOnce();
        }, this.intervalMs);
        // A pending tick must never hold the process open during teardown.
        this.timer.unref?.();
    }

    /** Stops polling and closes the database handle. Idempotent. */
    stop(): void {
        this.stopped = true;
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
        this.closeDatabase();
    }

    /** Runs one pass right after a prompt completes (never mid-turn). */
    async tickAfterPrompt(): Promise<void> {
        if (this.stopped || this.disabled || this.running) return;
        if (this.options.isRuntimeBusy()) return;
        await this.runOnce();
    }

    /**
     * One reconciliation pass. Returns the number of calls the hub confirmed
     * as stored; every failure is logged at debug and reported as zero.
     */
    async runOnce(): Promise<number> {
        if (this.stopped || this.disabled || this.running) return 0;
        // Held across the database open too: two overlapping passes could
        // otherwise both emit the same unseen parts.
        this.running = true;
        try {
            if (!this.db && !await this.openAndProbe()) return 0;
            if (this.stopped) return 0;
            // A rewind can reserve the runtime while the database open above
            // was awaiting; recheck before publishing so a pass never appends
            // into a transcript the hub will compare against the reservation.
            if (this.options.isRuntimeBusy()) return 0;
            const db = this.db;
            if (!db) return 0;
            const scope = this.collectScope(this.readSessions(db));
            if (scope === null) return 0;
            let emitted = 0;
            const nowMs = (this.options.now ?? Date.now)();
            // The window starts exactly at the attach moment: a part created
            // before this run attached may already be shown (the hub holds
            // earlier runs' cards), and re-emitting it would duplicate one.
            const windowStart = this.options.attachedAtMs;
            for (const sessionId of scope) {
                for (const row of this.readToolParts(db, sessionId, windowStart)) {
                    if (await this.emitPart(db, sessionId, row, windowStart, nowMs)) emitted++;
                }
            }
            return emitted;
        } catch (error) {
            logger.debug('[opencode-tool-call-reconciler] reconciliation pass failed', error);
            return 0;
        } finally {
            this.running = false;
        }
    }

    private closeDatabase(): void {
        const db = this.db;
        this.db = null;
        this.closeHandle(db);
    }

    private closeHandle(handle: ReconcilerDatabase | null): void {
        if (!handle) return;
        try {
            handle.close();
        } catch {
            // ignore
        }
    }

    private logOpenFailureOnce(error: unknown): void {
        if (this.openFailureLogged) return;
        this.openFailureLogged = true;
        logger.debug(`[opencode-tool-call-reconciler] OpenCode database unavailable: ${error}`);
    }

    /**
     * Opens the database read-only and probes for `session_part`. Returns
     * false when the database is unavailable (retried on later ticks) or the
     * table is missing (permanent: one debug log, then disabled).
     */
    private async openAndProbe(): Promise<boolean> {
        if (this.db) return true;
        const databasePath = this.databasePath;
        if (databasePath === null) {
            // `OPENCODE_DB=:memory:`: OpenCode keeps its database in memory,
            // so there is no file to reconcile — permanent, like a missing
            // table, and this will not change within a run.
            this.disabled = true;
            logger.debug('[opencode-tool-call-reconciler] OPENCODE_DB is :memory:; reconciler disabled');
            return false;
        }
        let opened: ReconcilerDatabase | null = null;
        try {
            opened = this.options.openDatabase
                ? await this.options.openDatabase(databasePath)
                : await defaultSqliteOpener(databasePath);
        } catch (error) {
            this.logOpenFailureOnce(error);
            return false;
        }
        // stop() may have landed during the open await: a handle resolved
        // after it is closed right away and never stored.
        if (this.stopped) {
            this.closeHandle(opened);
            return false;
        }
        if (!opened) {
            this.logOpenFailureOnce(new Error(`cannot open ${databasePath}`));
            return false;
        }
        try {
            const table = opened.prepare(
                "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_part'"
            ).get();
            if (!table) {
                // v1 storage (or a future layout without tool parts): nothing
                // to reconcile here, and this will not change within a run.
                this.closeHandle(opened);
                this.disabled = true;
                logger.debug('[opencode-tool-call-reconciler] session_part table not found; reconciler disabled');
                return false;
            }
        } catch (error) {
            this.logOpenFailureOnce(error);
            this.closeHandle(opened);
            return false;
        }
        this.openFailureLogged = false;
        this.db = opened;
        return true;
    }

    private readSessions(db: ReconcilerDatabase): SessionRow[] | null {
        try {
            return db.prepare('SELECT id, parent_id FROM session_v2').all() as SessionRow[];
        } catch (error) {
            logger.debug('[opencode-tool-call-reconciler] session_v2 read failed', error);
            return null;
        }
    }

    /**
     * The root session plus all descendants via `parent_id`, or null when the
     * launcher's native session id is not a `session_v2.id` (nothing in this
     * storage corresponds to the attached session).
     */
    private collectScope(rows: SessionRow[] | null): string[] | null {
        if (rows === null) return null;
        const childrenOf = new Map<string, string[]>();
        let rootFound = false;
        for (const row of rows) {
            const id = asString(row.id);
            if (!id) continue;
            if (id === this.options.rootSessionId) rootFound = true;
            const parentId = asString(row.parent_id);
            if (!parentId) continue;
            const siblings = childrenOf.get(parentId);
            if (siblings) siblings.push(id);
            else childrenOf.set(parentId, [id]);
        }
        if (!rootFound) {
            if (!this.missingRootLogged) {
                this.missingRootLogged = true;
                logger.debug(`[opencode-tool-call-reconciler] native session ${this.options.rootSessionId} not found in session_v2; skipping`);
            }
            return null;
        }
        const scope = [this.options.rootSessionId];
        const inScope = new Set(scope);
        for (let index = 0; index < scope.length; index++) {
            for (const childId of childrenOf.get(scope[index]) ?? []) {
                // Corrupt parentage can cycle within the tree; skip ids
                // already in scope so the walk always terminates.
                if (inScope.has(childId)) continue;
                inScope.add(childId);
                scope.push(childId);
            }
        }
        return scope;
    }

    /**
     * The attach-window filter lives in the query, and the payload column is
     * left out: a pass reads ids and timestamps only, and fetches each
     * survivor's `data` (which embeds full tool output) individually through
     * `readToolPartData` — after the window, terminal-age and seen filters
     * have rejected everything else.
     */
    private readToolParts(db: ReconcilerDatabase, sessionId: string, windowStart: number): ToolPartRow[] {
        try {
            return db.prepare(`
                SELECT message_id, ordinal, call_id, time_created, time_updated
                FROM session_part
                WHERE session_id = ? AND type = 'tool' AND time_created >= ?
                ORDER BY time_created ASC, ordinal ASC
            `).all(sessionId, windowStart) as ToolPartRow[];
        } catch (error) {
            logger.debug(`[opencode-tool-call-reconciler] session_part read failed for ${sessionId}`, error);
            return [];
        }
    }

    /**
     * Fetches one row's stored payload by its primary key, together with the
     * row's current window/age timestamps and call id: the second OpenCode
     * process can complete the call between the two queries, and the
     * eligibility re-check plus the emitted `createdAt` must read the same
     * row version as the payload. Null when the row has no usable key,
     * vanished between the two queries, or the read failed — every case
     * skips the row like any other ineligible one.
     */
    private readToolPartPayload(db: ReconcilerDatabase, row: ToolPartRow): ToolPartPayload | null {
        // Empty strings count as absent, same as null.
        const messageId = asString(row.message_id) || null;
        const ordinal = typeof row.ordinal === 'number' ? row.ordinal : null;
        if (messageId === null || ordinal === null) {
            logger.debug('[opencode-tool-call-reconciler] tool part row without a fetchable key skipped');
            return null;
        }
        try {
            const fetched = db.prepare('SELECT data, time_created, time_updated, call_id FROM session_part WHERE message_id = ? AND ordinal = ?')
                .get(messageId, ordinal) as { data?: unknown; time_created?: unknown; time_updated?: unknown; call_id?: unknown } | undefined;
            if (typeof fetched?.data !== 'string') return null;
            const timeCreated = typeof fetched.time_created === 'number' ? fetched.time_created : null;
            const timeUpdated = typeof fetched.time_updated === 'number' ? fetched.time_updated : null;
            if (timeCreated === null || timeUpdated === null) return null;
            return { data: fetched.data, timeCreated, timeUpdated, callId: asString(fetched.call_id) };
        } catch (error) {
            logger.debug('[opencode-tool-call-reconciler] tool part payload read failed', error);
            return null;
        }
    }

    /**
     * The dedupe-set spelling of one call id. Call ids are per-session
     * vocabulary, so the key is scoped to the session that owns the id: root
     * calls keep the bare id (what the ACP path emits for them), child calls
     * use OpenCode's `<childSessionId>:<callId>` prefix. A bare id seen in
     * one session must never suppress the same id in another.
     */
    private seenKey(sessionId: string, nativeCallId: string): string {
        return sessionId === this.options.rootSessionId ? nativeCallId : `${sessionId}:${nativeCallId}`;
    }

    private isSeen(sessionId: string, nativeCallId: string): boolean {
        return this.seenNativeCallIds.has(this.seenKey(sessionId, nativeCallId));
    }

    /** Emits one eligible part; returns whether the hub confirmed it stored. */
    private async emitPart(db: ReconcilerDatabase, sessionId: string, row: ToolPartRow, windowStart: number, nowMs: number): Promise<boolean> {
        const timeCreated = typeof row.time_created === 'number' ? row.time_created : null;
        const timeUpdated = typeof row.time_updated === 'number' ? row.time_updated : null;
        if (timeCreated === null || timeUpdated === null) return false;
        if (timeCreated < windowStart) return false;
        // Age and seen filters run before the payload read: after the first
        // pass nearly every in-window row is already seen, and reading plus
        // parsing those payloads every tick is the pass's dominant cost.
        // Rows with a null call_id fall through to the parsed `part.id`
        // below, after their payload has been fetched.
        if (timeUpdated > nowMs - this.terminalAgeMs) return false;
        const storedCallId = asString(row.call_id);
        if (storedCallId !== null && this.isSeen(sessionId, storedCallId)) return false;
        const payload = this.readToolPartPayload(db, row);
        if (payload === null) return false;
        let part: unknown;
        try {
            part = JSON.parse(payload.data);
        } catch (error) {
            logger.debug('[opencode-tool-call-reconciler] malformed tool part skipped', error);
            return false;
        }
        if (!isObject(part) || part.type !== 'tool') return false;
        const state = isObject(part.state) ? part.state : null;
        if (!state) return false;
        if (!TERMINAL_PART_STATUSES.has(asString(state.status) ?? '')) return false;
        // Re-check the window, terminal age and seen set against the payload
        // row's own version: the metadata row read above and this fetch can
        // straddle the second OpenCode process completing the call, and
        // emitting on the older version would judge eligibility by a row
        // that no longer exists and stamp it with stale timestamps.
        if (payload.timeCreated < windowStart) return false;
        if (payload.timeUpdated > nowMs - this.terminalAgeMs) return false;
        // Empty strings count as absent, same as null.
        const nativeCallId = asString(part.id) || payload.callId;
        if (!nativeCallId || this.isSeen(sessionId, nativeCallId)) return false;
        const name = asString(part.name);
        if (!name) return false;

        // Built from the session-scoped native id: a child card carries the
        // same `<childSessionId>:<callId>#<uuid>` spelling the live ACP path
        // emits, and the dedupe key stays scoped to the session that owns
        // the call id.
        const key = this.seenKey(sessionId, nativeCallId);
        let call = this.backfillCalls.get(key);
        if (call === undefined) {
            call = { lifetimeId: formatToolCallLifetimeId(key), unconfirmedAttempts: 0, sentLocalIds: new Set() };
            this.backfillCalls.set(key, call);
        }
        const lifetimeId = call.lifetimeId;
        // The resend keys of this call's two sends: stable across passes, so
        // the hub dedupes every resend against the row it already holds.
        const callLocalId = backfillLocalId(lifetimeId, 'call');
        const resultLocalId = backfillLocalId(lifetimeId, 'result');
        const canonical = canonicalizeDiffToolInput(state.input, name);
        const title = asString(state.title);
        const callOutcome = await this.options.onMessage({
            type: 'tool_call',
            id: lifetimeId,
            // Live cards name the call after its title first
            // (deriveToolNameWithSource); canonical diff shapes keep their
            // Edit/Write name, as on the ACP path.
            name: canonical ? canonical.name : (title || name),
            input: canonical ? canonical.input : state.input,
            status: state.status === 'completed' ? 'completed' : 'failed',
            ...(title ? { title } : {})
        }, payload.timeCreated, callLocalId);
        call.sentLocalIds.add(callLocalId);
        if (callOutcome !== 'stored') {
            // Deferred by the hub's rewind fence, or the acknowledgement was
            // lost: keep the call unseen (and skip its result, which would
            // orphan a row referencing a call that never stored) so a later
            // pass resends the pair under the same lifetime id. Only an
            // unconfirmed send burns the retry budget; once it is exhausted
            // the call is abandoned instead of resent forever.
            if (callOutcome === 'unconfirmed') this.countUnconfirmedSend(call, key);
            return false;
        }
        const resultOutcome = await this.options.onMessage({
            type: 'tool_result',
            id: lifetimeId,
            output: reconciledToolResultOutput(state),
            status: state.status === 'completed' ? 'completed' : 'failed'
        }, payload.timeUpdated, resultLocalId);
        call.sentLocalIds.add(resultLocalId);
        if (resultOutcome !== 'stored') {
            if (resultOutcome === 'unconfirmed') this.countUnconfirmedSend(call, key);
            return false;
        }
        // Both sends confirmed stored: only now count the call as seen. A
        // retry after a lost acknowledgement reuses the same lifetime id and
        // local ids, so the hub returns the earlier rows instead of adding
        // duplicates.
        this.seenNativeCallIds.add(key);
        this.backfillCalls.delete(key);
        return true;
    }

    /**
     * Counts one unconfirmed send for `call` and abandons it once the retry
     * budget is exhausted (see `abandonCall`). Deferred sends never reach
     * here: a rewind ends, so they must not burn the budget.
     */
    private countUnconfirmedSend(call: BackfillCallState, key: string): void {
        call.unconfirmedAttempts += 1;
        if (call.unconfirmedAttempts >= MAX_UNCONFIRMED_BACKFILL_SENDS) {
            this.abandonCall(key, call);
        }
    }

    /**
     * Stops retrying a call whose sends never got acknowledged: marks it seen
     * so no later pass resends it, and hands the local ids it sent to
     * `onAbandon` — a hub that stored them without acking still shows them,
     * and a hub that acks them stored ignores the acknowledgement for rows it
     * already holds invoked.
     */
    private abandonCall(key: string, call: BackfillCallState): void {
        this.seenNativeCallIds.add(key);
        this.backfillCalls.delete(key);
        logger.debug(`[opencode-tool-call-reconciler] backfill gave up after ${call.unconfirmedAttempts} unconfirmed sends; acknowledging ${call.sentLocalIds.size} local id(s) for ${call.lifetimeId}`);
        this.options.onAbandon?.([...call.sentLocalIds]);
    }
}
