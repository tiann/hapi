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
 * - only the attached root session's own parts — never a descendant
 *   (subagent) session: OpenCode's committed rewind deletes the rewound
 *   session's messages but leaves descendant sessions and their parts in
 *   storage, so a pass that walked `parent_id` would re-insert a
 *   subagent's call into a transcript the rewind already removed it from;
 * - only parts created at or after the current window start (initially when
 *   this launcher run attached, moved forward to the commit time on each
 *   committed rewind so post-rewind passes re-attach cleanly);
 * - only terminal parts (`state.status` completed/error) whose
 *   `time_updated` is at least TERMINAL_AGE_MS old, so HAPI's own in-flight
 *   ACP delivery always wins the race for a call it is about to show;
 * - calls the ACP path already showed since the current window start are
 *   skipped by matching each shown occurrence (`markSeen`) to the
 *   not-yet-matched stored part with the same call id whose `time_created` is
 *   nearest its first-seen time (ties go to the earlier row); a part stored
 *   without a call id joins the match through the part id its emission falls
 *   back to. Parts this run already backfilled or is retrying are excluded
 *   from the match pool.
 *
 * Declared limit: a call another process completed before a committed rewind
 * that was not yet backfilled is not backfilled after it. This is the same
 * kind of limit as calls created before HAPI attached: moving the cutoff to
 * the commit time avoids keeping cross-rewind occurrence state.
 *
 * Emitted calls are backfill messages carrying stable local ids derived from
 * the call's lifetime id: the CLI sends each call and its result to the hub
 * as ONE pair — the hub stores both rows in one transaction, so a socket drop
 * or a launcher restart can no longer split the pair and leave a completed
 * card without its output — fences the pair while an OpenCode rewind is
 * pending, acknowledges it as stored or deferred, and stores each
 * (session, localId) pair once, so a resend of a pair whose acknowledgement
 * was lost returns the rows the hub already holds instead of appending
 * duplicates. The reconciler's own backfilled set, retry state and lifetime
 * ids are keyed by the part's exact identity (`message_id`, ordinal): two
 * parts sharing a call id under different assistant messages are independent
 * calls and both can be backfilled. A part counts as backfilled only once
 * its pair is acked stored; a deferred send leaves it out of that set so a
 * later pass resends the pair under the same lifetime id. An unconfirmed
 * send is never fatal:
 * resends are idempotent on every hub that accepts localIds (the
 * `(session_id, local_id)` dedupe and the store's existing-row return for an
 * already-stored localId), so the call stays eligible for the run's lifetime
 * and retries with exponential backoff (see `countUnconfirmedSend`), costing
 * one lookup per retry and never duplicating. At the third consecutive
 * unconfirmed outcome the sent local ids go to `onAcknowledgeSentLocalIds`
 * exactly once: a hub that stored the rows un-invoked still shows them; on a
 * current hub the rows are stored invoked at insert, so the `invoked_at IS
 * NULL` guard makes the acknowledgement inert.
 *
 * Every failure (locked database, malformed JSON, missing columns) is logged
 * at debug and skipped — nothing is ever thrown into the launcher.
 */

/** How often the reconciler polls OpenCode storage while attached. */
const TICK_INTERVAL_MS = 5_000;

/**
 * Retry backoff of one backfilled call whose sends keep coming back
 * unconfirmed: after the n-th consecutive unconfirmed outcome the call is
 * skipped until `now + min(BACKFILL_RETRY_BASE_MS * 2^(n-1),
 * BACKFILL_RETRY_MAX_MS)`. Never abandonment — the call stays eligible for
 * the run's lifetime (see the module comment).
 */
const BACKFILL_RETRY_BASE_MS = 5_000;
const BACKFILL_RETRY_MAX_MS = 300_000;

/**
 * Consecutive unconfirmed outcomes that trigger the one-shot
 * messages-consumed acknowledgement of the call's sent local ids (see
 * `countUnconfirmedSend`).
 */
const BACKFILL_ACK_LOCAL_IDS_AT = 3;

/**
 * What one backfilled pair send resolved to: 'stored' (the hub durably holds
 * both rows), 'deferred' (nothing reached the hub — its rewind fence owns the
 * transcript, or the client had no connection; retry, never advance the
 * resend backoff) or 'unconfirmed' (the send went out on a connected socket
 * but its acknowledgement timed out or was malformed; backs the call off).
 */
export type BackfillSendOutcome = 'stored' | 'deferred' | 'unconfirmed';

/**
 * One backfilled tool call and its result, sent to the hub together: the
 * two halves never travel separately, so the hub can store both rows in one
 * transaction.
 */
export type BackfillCallPair = {
    /** The `tool_call` message, shaped exactly like the ACP path's. */
    call: AgentMessage;
    /** Epoch ms the hub stamps the call row with (the part's creation). */
    callCreatedAt: number;
    /** The resend key the hub dedupes the call row on. */
    callLocalId: string;
    /** The `tool_result` message, shaped exactly like the ACP path's. */
    result: AgentMessage;
    /** Epoch ms the hub stamps the result row with (the part's completion). */
    resultCreatedAt: number;
    /** The resend key the hub dedupes the result row on. */
    resultLocalId: string;
    /** The native part's message id, stored on both hub rows so a rewind can
     *  keep or drop the pair with the native message it came from. */
    nativeMessageId: string;
};

/**
 * The stable hub local id of one backfilled row: derived from the call's
 * lifetime id, so every resend of the same row carries the same id and the
 * hub returns the row it already stored for that id instead of appending a
 * duplicate.
 */
function backfillLocalId(lifetimeId: string, kind: 'call' | 'result'): string {
    return `opencode-backfill:${lifetimeId}:${kind}`;
}

/**
 * The dedupe key of one stored part: its exact identity `(message_id,
 * ordinal)`. OpenCode stores one part row per call occurrence, so two parts
 * sharing a native call id under different assistant messages are different
 * keys — and independent backfillable calls.
 */
function partIdentityKey(messageId: string, ordinal: number): string {
    return `${messageId}\u0000${ordinal}`;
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
     * Emitter for each backfilled call: its `tool_call` and `tool_result` in
     * ONE send, shaped exactly like the ACP path's agent messages, each with
     * the epoch ms the hub stamps the row with and the resend key the hub
     * dedupes on. The returned outcome says how the pair resolved:
     * 'deferred' or 'unconfirmed' keeps the call out of the backfilled set,
     * so a later pass resends it under the same lifetime id and local ids;
     * 'unconfirmed' also pushes the call's resend backoff.
     */
    onPair: (pair: BackfillCallPair) => BackfillSendOutcome | Promise<BackfillSendOutcome>;
    /**
     * Called exactly once when a call's unconfirmed streak reaches
     * BACKFILL_ACK_LOCAL_IDS_AT: the local ids it sent (in send order) are
     * handed over so the caller can acknowledge them (messages-consumed) —
     * a hub without the acknowledgement stored them un-invoked and still
     * shows them, while a hub that acks them stored ignores the
     * acknowledgement for rows it already holds invoked. The call itself is
     * NOT marked backfilled: it stays eligible for resend for the run's
     * lifetime.
     */
    onAcknowledgeSentLocalIds?: (localIds: string[]) => void;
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
    /** The row's primary key: the part's exact identity. */
    messageId: string;
    ordinal: number;
};

/** Retry state of one backfilled call, kept across passes until it is
 *  confirmed backfilled or dropped by a later rewind commit. */
type BackfillCallState = {
    /** Stable id of the call's lifetime: every resend reuses it. */
    lifetimeId: string;
    /** Creation time of the stored part, used to drop pre-commit retries. */
    timeCreated: number;
    /** Consecutive unconfirmed outcomes so far — drives the resend backoff
     *  (`skipUntilMs`). Deferred outcomes never advance it (a rewind ends);
     *  a stored outcome ends the sequence with the call. */
    unconfirmedAttempts: number;
    /** Epoch ms before which the call is skipped while its unconfirmed
     *  streak backs off; 0 when no backoff is pending. */
    skipUntilMs: number;
    /** Local ids actually sent for this call (unique, in send order) — what
     *  the one-shot messages-consumed acknowledgement covers. A resend
     *  repeats an id already in here. */
    sentLocalIds: Set<string>;
};

/**
 * Projects a tool part's stored content blocks exactly as the live OpenCode
 * ACP path does: a text block becomes
 * `{type:'content', content:{type:'text', …}}`, a block whose `uri` is a
 * base64 `data:image/...` URI becomes
 * `{type:'content', content:{type:'image', …}}`, and every other block is
 * dropped. Forwarding raw blocks instead would make the result normalizer
 * reject the mixed array and hide the text a live card keeps. Null when the
 * part carries no array.
 */
function partContentToAcpBlocks(content: unknown): unknown[] | null {
    if (!Array.isArray(content)) return null;
    const projected: unknown[] = [];
    for (const block of content) {
        if (isObject(block) && block.type === 'text' && typeof block.text === 'string') {
            projected.push({ type: 'content', content: { type: 'text', text: block.text } });
            continue;
        }
        const uri = isObject(block) && typeof block.uri === 'string' ? block.uri : null;
        const match = uri === null ? null : /^data:([^;,]+)(?:;[^,]*)*;base64,(.*)$/.exec(uri);
        if (match?.[1]?.startsWith('image/') && match[2] !== undefined) {
            projected.push({ type: 'content', content: { type: 'image', mimeType: match[1], data: match[2] } });
        }
    }
    return projected;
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

/**
 * The ACP tool kind a live OpenCode card carries for a tool name OpenCode
 * stores in its v2 parts — the same mapping OpenCode's own ACP server
 * applies. The web client picks the card renderer from the kind (the
 * terminal view for `execute`), so a backfilled card without it — notably a
 * titled shell call, whose title becomes the name — falls back to the
 * generic output view. Unrecognized tools are `other`, like an unknown live
 * tool.
 */
const STORED_TOOL_ACP_KINDS = new Map<string, string>([
    ['bash', 'execute'],
    ['shell', 'execute'],
    ['edit', 'edit'],
    ['write', 'edit'],
    ['patch', 'edit'],
    ['multiedit', 'edit'],
    ['read', 'read'],
    ['list', 'read'],
    ['grep', 'search'],
    ['glob', 'search'],
    ['webfetch', 'fetch']
]);

function acpKindForStoredToolName(toolName: string): string {
    return STORED_TOOL_ACP_KINDS.get(toolName) ?? 'other';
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
     * Current backfill cutoff in epoch ms. Starts at `options.attachedAtMs`
     * and advances to the commit time when a rewind commits.
     */
    private windowStartMs: number;

    /**
     * Live lifetime ids shown per native call id since the current window
     * start, mapped to the epoch ms each occurrence was first seen.
     */
    private readonly shownOccurrences = new Map<string, Map<string, number>>();
    /**
     * The part each shown occurrence matched, per native call id. A match stays:
     * a later part with a reused id can lie nearer to the first-seen time.
     */
    private readonly boundOccurrences = new Map<string, Map<string, string>>();

    /**
     * Parts whose backfill sends the hub confirmed stored, keyed by the
     * part's exact identity: the reconciler's own dedupe, independent of
     * the live path's time matching. Such rows are the other process's
     * calls, so later passes skip them and never offer them as match
     * candidates for a live occurrence.
     */
    private readonly backfilledParts = new Set<string>();

    /**
     * Retry state of each emitted call, keyed by the part identity key of
     * its stored part. A retry after a deferred or unconfirmed send reuses
     * the same lifetime id and local ids, so the hub returns the rows it
     * already holds instead of adding a second card; removed when the part
     * is confirmed backfilled.
     */
    private readonly backfillCalls = new Map<string, BackfillCallState>();

    /**
     * The operation id whose committed rewind already moved the window.
     * Consumption of a committed operation can be retried, and the retry
     * must not advance the cutoff a second time past calls made since.
     */
    private rewoundOperationId: string | undefined;

    constructor(options: OpencodeToolCallReconcilerOptions) {
        this.options = options;
        this.databasePath = options.databasePath ?? resolveOpencodeDatabasePath();
        this.intervalMs = options.intervalMs ?? TICK_INTERVAL_MS;
        this.terminalAgeMs = options.terminalAgeMs ?? TERMINAL_AGE_MS;
        this.windowStartMs = options.attachedAtMs;
    }

    /**
     * Records that the ACP path showed `agentMessageId` at the current time.
     * Distinct lifetime ids count as separate occurrences; repeated status
     * ticks of the same id keep their first-seen timestamp.
     */
    markSeen(agentMessageId: string): void {
        const nativeCallId = parseToolCallLifetimeId(agentMessageId) ?? agentMessageId;
        let occurrences = this.shownOccurrences.get(nativeCallId);
        if (!occurrences) {
            occurrences = new Map();
            this.shownOccurrences.set(nativeCallId, occurrences);
        }
        if (!occurrences.has(agentMessageId)) {
            occurrences.set(agentMessageId, (this.options.now ?? Date.now)());
        }
    }

    /**
     * Restarts matching at a committed rewind by treating the native commit
     * time as a fresh attach: clears live occurrences, moves the window start
     * forward, and drops retry state for pre-commit parts while keeping
     * already-acknowledged parts recorded. Idempotent per operation id: a
     * retried consumption of the same operation leaves the window unchanged.
     * A commit time that is not a finite number only records the operation id:
     * a journal without a recorded time comes from an older build and is
     * recovered by a freshly started launcher, which has shown nothing yet and
     * whose window already starts at attach, so nothing needs to move.
     */
    noteRewindCommitted(operationId: string, commitMs: number | undefined): void {
        if (this.rewoundOperationId === operationId) return;
        this.rewoundOperationId = operationId;
        if (commitMs === undefined || !Number.isFinite(commitMs)) return;
        this.windowStartMs = Math.max(this.windowStartMs, commitMs);
        this.shownOccurrences.clear();
        this.boundOccurrences.clear();
        for (const [key, call] of this.backfillCalls) {
            if (call.timeCreated < this.windowStartMs) {
                this.backfillCalls.delete(key);
            }
        }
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
        // otherwise both emit the same eligible parts.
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
            if (!this.rootSessionPresent(this.readSessions(db))) return 0;
            let emitted = 0;
            const nowMs = (this.options.now ?? Date.now)();
            const windowStart = this.windowStartMs;
            const rows = this.readToolParts(db, this.options.rootSessionId, windowStart);
            if (rows === null) return emitted;
            const liveMatchedRows = this.matchLiveOccurrences(rows, this.resolveFallbackCallIds(db, rows));
            for (let index = 0; index < rows.length; index++) {
                if (await this.emitPart(db, rows[index]!, index, liveMatchedRows, nowMs)) emitted++;
                // The gate can close while a send was awaiting its ack (a
                // prompt starting, a rewind reserving the transcript):
                // stop the pass and leave the remaining calls for the next
                // one.
                if (this.options.isRuntimeBusy()) return emitted;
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
            return db.prepare('SELECT id FROM session_v2').all() as SessionRow[];
        } catch (error) {
            logger.debug('[opencode-tool-call-reconciler] session_v2 read failed', error);
            return null;
        }
    }

    /**
     * Whether the launcher's native session id exists as a `session_v2` row
     * (when it does not, nothing in this storage corresponds to the attached
     * session and the pass is skipped). Only the attached root session is
     * ever read — descendant sessions are deliberately out of scope (see the
     * module comment).
     */
    private rootSessionPresent(rows: SessionRow[] | null): boolean {
        if (rows === null) return false;
        if (rows.some(row => asString(row.id) === this.options.rootSessionId)) return true;
        if (!this.missingRootLogged) {
            this.missingRootLogged = true;
            logger.debug(`[opencode-tool-call-reconciler] native session ${this.options.rootSessionId} not found in session_v2; skipping`);
        }
        return false;
    }

    /**
     * The attach-window filter lives in the query, and the payload column is
     * left out: a pass reads ids and timestamps only, and fetches each
     * survivor's `data` (which embeds full tool output) individually through
     * `readToolPartPayload` — after the window, terminal-age, live-match
     * and own-backfill filters have rejected everything else.
     *
     * Null on a failed read — the caller skips the pass.
     */
    private readToolParts(db: ReconcilerDatabase, sessionId: string, windowStart: number): ToolPartRow[] | null {
        try {
            return db.prepare(`
                SELECT message_id, ordinal, call_id, time_created, time_updated
                FROM session_part
                WHERE session_id = ? AND type = 'tool' AND time_created >= ?
                ORDER BY time_created ASC, ordinal ASC
            `).all(sessionId, windowStart) as ToolPartRow[];
        } catch (error) {
            logger.debug(`[opencode-tool-call-reconciler] session_part read failed for ${sessionId}`, error);
            return null;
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
            return { data: fetched.data, timeCreated, timeUpdated, callId: asString(fetched.call_id), messageId, ordinal };
        } catch (error) {
            logger.debug('[opencode-tool-call-reconciler] tool part payload read failed', error);
            return null;
        }
    }

    /**
     * Resolves the call id of each row stored without one from its part
     * payload — the same `part.id` the emission falls back to — so those
     * rows take part in the live-occurrence match like any other row. Only
     * those rows' payloads are read. A row whose payload cannot be read or
     * parsed resolves to nothing and keeps the emission-time fallback.
     */
    private resolveFallbackCallIds(db: ReconcilerDatabase, rows: ToolPartRow[]): Map<number, string> {
        const resolved = new Map<number, string>();
        for (let index = 0; index < rows.length; index++) {
            // Empty strings count as absent, same as null.
            if (asString(rows[index]!.call_id)) continue;
            const payload = this.readToolPartPayload(db, rows[index]!);
            if (payload === null) continue;
            let part: unknown;
            try {
                part = JSON.parse(payload.data);
            } catch (error) {
                logger.debug('[opencode-tool-call-reconciler] malformed tool part skipped', error);
                continue;
            }
            if (!isObject(part) || part.type !== 'tool') continue;
            const partId = asString(part.id);
            if (partId !== null) resolved.set(index, partId);
        }
        return resolved;
    }

    /**
     * Matches each shown occurrence to a stored part with the same call id.
     * A bound occurrence keeps its part while the part is stored. Each other
     * occurrence takes the unclaimed part whose `time_created` is nearest its
     * first-seen time; parts already backfilled or pending retry are excluded,
     * and ties go to the earlier `(time_created, ordinal)` row. Rows stored
     * without a call id join through their resolved part ids.
     */
    private matchLiveOccurrences(rows: ToolPartRow[], fallbackCallIds: Map<number, string>): Set<number> {
        const matched = new Set<number>();
        if (this.shownOccurrences.size === 0) return matched;
        const rowsByCallId = new Map<string, number[]>();
        for (let index = 0; index < rows.length; index++) {
            // Empty strings count as absent, same as null.
            const callId = asString(rows[index]!.call_id) || fallbackCallIds.get(index);
            if (!callId) continue;
            const indexes = rowsByCallId.get(callId);
            if (indexes) indexes.push(index);
            else rowsByCallId.set(callId, [index]);
        }
        for (const [callId, indexes] of rowsByCallId) {
            const occurrences = this.shownOccurrences.get(callId);
            if (!occurrences || occurrences.size === 0) continue;

            const rowInfo = new Map<number, { key: string | null; timeCreated: number | null }>();
            const indexByKey = new Map<string, number>();
            for (const index of indexes) {
                const row = rows[index]!;
                const messageId = asString(row.message_id);
                const ordinal = typeof row.ordinal === 'number' ? row.ordinal : null;
                const key = messageId !== null && ordinal !== null ? partIdentityKey(messageId, ordinal) : null;
                rowInfo.set(index, { key, timeCreated: typeof row.time_created === 'number' ? row.time_created : null });
                if (key !== null) indexByKey.set(key, index);
            }

            let bindings = this.boundOccurrences.get(callId);
            if (!bindings) {
                bindings = new Map();
                this.boundOccurrences.set(callId, bindings);
            }

            const claimed = new Set<number>();
            for (const [agentMessageId, boundKey] of [...bindings]) {
                const index = indexByKey.get(boundKey);
                if (index === undefined) {
                    bindings.delete(agentMessageId);
                    continue;
                }
                matched.add(index);
                claimed.add(index);
            }

            const pool: Array<{ index: number; timeCreated: number; key: string | null }> = [];
            for (const index of indexes) {
                if (claimed.has(index)) continue;
                const info = rowInfo.get(index)!;
                if (info.key !== null && (this.backfilledParts.has(info.key) || this.backfillCalls.has(info.key))) continue;
                if (info.timeCreated === null) continue;
                pool.push({ index, timeCreated: info.timeCreated, key: info.key });
            }

            const unbound = [...occurrences.entries()]
                .filter(([agentMessageId]) => !bindings.has(agentMessageId))
                .sort((a, b) => a[1] - b[1]);
            for (const [agentMessageId, firstSeenMs] of unbound) {
                if (pool.length === 0) break;
                let best = 0;
                let bestDistance = Math.abs(pool[0]!.timeCreated - firstSeenMs);
                for (let k = 1; k < pool.length; k++) {
                    const distance = Math.abs(pool[k]!.timeCreated - firstSeenMs);
                    if (distance < bestDistance) {
                        best = k;
                        bestDistance = distance;
                    }
                }
                const chosen = pool[best]!;
                matched.add(chosen.index);
                // Only identity-bearing parts can keep a stable binding.
                if (chosen.key !== null) bindings.set(agentMessageId, chosen.key);
                pool.splice(best, 1);
            }
        }
        return matched;
    }

    /** Emits one eligible part; returns whether the hub confirmed it stored. */
    private async emitPart(db: ReconcilerDatabase, row: ToolPartRow, rowIndex: number, liveMatchedRows: Set<number>, nowMs: number): Promise<boolean> {
        const timeCreated = typeof row.time_created === 'number' ? row.time_created : null;
        const timeUpdated = typeof row.time_updated === 'number' ? row.time_updated : null;
        if (timeCreated === null || timeUpdated === null) return false;
        if (timeCreated < this.windowStartMs) return false;
        // Age, live-match and own-backfill filters run before the payload
        // read: after the first pass nearly every in-window row is already
        // accounted for, and reading plus parsing those payloads every tick
        // is the pass's dominant cost. Rows with a null call_id fall through
        // to the parsed `part.id` below, after their payload has been
        // fetched.
        if (timeUpdated > nowMs - this.terminalAgeMs) return false;
        // The live path showed this row's call: its occurrence matched this
        // row by time (see `matchLiveOccurrences`).
        if (liveMatchedRows.has(rowIndex)) return false;
        const rowMessageId = asString(row.message_id);
        const rowOrdinal = typeof row.ordinal === 'number' ? row.ordinal : null;
        if (rowMessageId !== null && rowOrdinal !== null
            && this.backfilledParts.has(partIdentityKey(rowMessageId, rowOrdinal))) return false;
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
        // Re-check the window and terminal age against the payload row's
        // own version: the metadata row read above and this fetch can
        // straddle the second OpenCode process completing the call, and
        // emitting on the older version would judge eligibility by a row
        // that no longer exists and stamp it with stale timestamps.
        if (payload.timeCreated < this.windowStartMs) return false;
        if (payload.timeUpdated > nowMs - this.terminalAgeMs) return false;
        // Empty strings count as absent, same as null.
        const nativeCallId = asString(part.id) || payload.callId;
        if (!nativeCallId) return false;
        const name = asString(part.name);
        if (!name) return false;

        // Keyed by the part's exact identity: two parts sharing the call id
        // under different assistant messages are independent calls, each
        // with its own lifetime id and resend state.
        const key = partIdentityKey(payload.messageId, payload.ordinal);
        let call = this.backfillCalls.get(key);
        if (call === undefined) {
            call = {
                lifetimeId: formatToolCallLifetimeId(nativeCallId),
                timeCreated: payload.timeCreated,
                unconfirmedAttempts: 0,
                skipUntilMs: 0,
                sentLocalIds: new Set()
            };
            this.backfillCalls.set(key, call);
        }
        // An unconfirmed streak backs this call off: skip it until its
        // deadline; the next pass resends it.
        if (nowMs < call.skipUntilMs) return false;
        const lifetimeId = call.lifetimeId;
        // The resend keys of this call's two rows: stable across passes, so
        // the hub dedupes every resend against the row it already holds.
        const callLocalId = backfillLocalId(lifetimeId, 'call');
        const resultLocalId = backfillLocalId(lifetimeId, 'result');
        const canonical = canonicalizeDiffToolInput(state.input, name);
        const title = asString(state.title);
        // The gate can close between the pass's opening check and here (a
        // prompt starting, a rewind reserving the transcript): recheck it
        // before the send so the pass never writes into a busy runtime. The
        // pair is one send: a stop can no longer leave the call stored
        // without its result.
        if (this.options.isRuntimeBusy()) return false;
        const pairOutcome = await this.options.onPair({
            call: {
                type: 'tool_call',
                id: lifetimeId,
                // Live cards name the call after its title first
                // (deriveToolNameWithSource); canonical diff shapes keep their
                // Edit/Write name, as on the ACP path.
                name: canonical ? canonical.name : (title || name),
                input: canonical ? canonical.input : state.input,
                status: state.status === 'completed' ? 'completed' : 'failed',
                // The ACP kind a live OpenCode card carries for this tool: the
                // web picks the renderer from it (the terminal view for shell
                // commands), so a backfilled card must not lose it.
                kind: acpKindForStoredToolName(name),
                ...(title ? { title } : {})
            },
            callCreatedAt: payload.timeCreated,
            callLocalId,
            result: {
                type: 'tool_result',
                id: lifetimeId,
                output: reconciledToolResultOutput(state),
                status: state.status === 'completed' ? 'completed' : 'failed'
            },
            resultCreatedAt: payload.timeUpdated,
            resultLocalId,
            nativeMessageId: payload.messageId
        });
        call.sentLocalIds.add(callLocalId);
        call.sentLocalIds.add(resultLocalId);
        if (pairOutcome !== 'stored') {
            // Deferred by the hub's rewind fence, or the acknowledgement was
            // lost: leave the call out of the backfilled set so a later pass
            // resends the pair under the same lifetime id. An unconfirmed
            // outcome also pushes the call's resend backoff.
            if (pairOutcome === 'unconfirmed') this.countUnconfirmedSend(call, nowMs);
            return false;
        }
        // The pair is confirmed stored: only now count the part as
        // backfilled. A retry after a lost acknowledgement reuses the same
        // lifetime id and local ids, so the hub returns the earlier rows
        // instead of adding duplicates.
        this.backfilledParts.add(key);
        this.backfillCalls.delete(key);
        return true;
    }

    /**
     * Counts one unconfirmed send for `call` and backs the call off until
     * `nowMs + min(BACKFILL_RETRY_BASE_MS * 2^(n-1), BACKFILL_RETRY_MAX_MS)`
     * (see the retry note in the module comment). Never abandonment: the
     * call stays eligible for the run's lifetime, and resends are idempotent
     * on every hub that accepts localIds, so retrying with backoff costs one
     * lookup per retry and never duplicates. Deferred sends never reach
     * here: a rewind ends, so they must not advance the backoff.
     */
    private countUnconfirmedSend(call: BackfillCallState, nowMs: number): void {
        call.unconfirmedAttempts += 1;
        const backoffMs = Math.min(
            BACKFILL_RETRY_BASE_MS * 2 ** (call.unconfirmedAttempts - 1),
            BACKFILL_RETRY_MAX_MS
        );
        call.skipUntilMs = nowMs + backoffMs;
        if (call.unconfirmedAttempts === BACKFILL_ACK_LOCAL_IDS_AT) {
            // Third consecutive unconfirmed outcome: hand the sent local ids
            // to the caller exactly once so it can acknowledge them with
            // messages-consumed — a hub without the acknowledgement stored
            // these rows un-invoked, and on a current hub the
            // `invoked_at IS NULL` guard makes the acknowledgement inert.
            // The call itself stays out of the backfilled set: the sends may
            // still land.
            logger.debug(`[opencode-tool-call-reconciler] acknowledging ${call.sentLocalIds.size} local id(s) after ${call.unconfirmedAttempts} unconfirmed sends for ${call.lifetimeId}; the call stays eligible for resend`);
            this.options.onAcknowledgeSentLocalIds?.([...call.sentLocalIds]);
        }
    }
}
