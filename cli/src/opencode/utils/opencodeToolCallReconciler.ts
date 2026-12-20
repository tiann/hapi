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
 * - only parts created at or after the moment this launcher run attached to
 *   the native session (older parts predate this run — the hub may already
 *   hold them);
 * - only terminal parts (`state.status` completed/error) whose
 *   `time_updated` is at least TERMINAL_AGE_MS old, so HAPI's own in-flight
 *   ACP delivery always wins the race for a call it is about to show;
 * - calls the ACP path already showed in this run are skipped by matching
 *   those shown occurrences to the stored parts they belong to (`markSeen`,
 *   fed by the launcher for every tool event it emits): an assistant message
 *   can reuse a provider call id (`shell:0`), and the live path shows each
 *   occurrence under its own lifetime id at its own time, so each shown
 *   occurrence is matched to the stored part of that call id whose
 *   `time_created` is nearest its first-seen time among the rows created at
 *   most `BIND_SKEW_MS` after that time — a row created later than the skew
 *   belongs to a different call and never joins the occurrence's candidates.
 *   Matched parts are the shown ones; the remaining terminal parts are
 *   backfill candidates. Parts this run already backfilled (or is retrying)
 *   are the other process's and never match a live occurrence. A match binds
 *   the occurrence to the part's exact identity: the occurrence keeps that
 *   row on later passes instead of re-matching, and when the row leaves the
 *   window — a committed rewind deleted the part — the occurrence is retired,
 *   so a later call reusing the native call id is backfilled instead of being
 *   swallowed by a stale occurrence. The launcher reports committed rewinds
 *   (`noteRewindCommitted`); the next pass binds still-unbound occurrences
 *   first — an occurrence first seen before the commit may bind only rows
 *   created before the commit, so it cannot take a post-rewind row — and
 *   retires the ones that remain unbound and were first seen before the
 *   commit.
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

/**
 * The newest a bind candidate's `time_created` may be relative to an
 * occurrence's first-seen time: an occurrence may bind only a row whose
 * `time_created` is at most `firstSeenMs + BIND_SKEW_MS`. OpenCode creates the
 * stored part when the tool input starts and the live ACP event for that call
 * arrives after it on the same host clock, so the occurrence's own part is
 * always created at or before its first-seen time (the skew leaves room for
 * clock and delivery jitter). A row created beyond the skew belongs to a
 * different call — most importantly one stored after a committed rewind (a
 * retry turn reusing the call id, or a later external call) — and must stay
 * available for backfill instead of being swallowed. Rows outside the bound
 * are never candidates for that occurrence; the nearest-time choice among
 * the remaining candidates (and its earlier-row tie rule) is unchanged.
 */
const BIND_SKEW_MS = 2_000;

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

/** One shown occurrence of a native call id: when the live path first
 *  reported it, and the stored part it matched. */
type ShownOccurrence = {
    /** Epoch ms the live path first reported this occurrence. */
    firstSeenMs: number;
    /**
     * The part identity key `(message_id, ordinal)` of the window row this
     * occurrence matched. While that row exists the occurrence keeps it (no
     * re-matching, and no other occurrence may take the row); when the row
     * leaves the window the occurrence is retired. Undefined until a pass
     * matches the occurrence to a row.
     */
    boundPartKey?: string;
};

/** Retry state of one backfilled call, kept across passes until it is
 *  confirmed backfilled. */
type BackfillCallState = {
    /** Stable id of the call's lifetime: every resend reuses it. */
    lifetimeId: string;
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
     * The lifetime ids the ACP path showed per native call id, mapped to each
     * occurrence's state — filled from every tool event the ACP path emits
     * (see `markSeen`). The live path mints one lifetime id
     * `<nativeCallId>#<uuid>` per occurrence of a call id an assistant
     * message reused, and every status tick of one occurrence repeats its
     * lifetime id, so the inner map is the set of occurrences HAPI already
     * showed, each timed to when the live path first reported it.
     *
     * Residual limit of time matching: when two processes start the same
     * call id at nearly the same instant, an occurrence may be matched to
     * the wrong stored row (the two can swap); the bind skew keeps rows
     * created later than the skew out of every match, so a swap stays
     * confined to rows within that window of the first-seen time. Every
     * occurrence still matches at most one distinct row, so nothing is
     * duplicated or lost in count.
     */
    private readonly shownOccurrences = new Map<string, Map<string, ShownOccurrence>>();

    /**
     * Epoch ms of the most recent committed OpenCode rewind the launcher
     * reported (`noteRewindCommitted`), pending until a pass consumes it:
     * that pass binds still-unbound occurrences to the current rows first —
     * an occurrence first seen before the commit may bind only rows created
     * before the commit — then retires the occurrences that remain unbound
     * and were first seen before the commit.
     */
    private pendingRewindCommitMs: number | undefined;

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

    constructor(options: OpencodeToolCallReconcilerOptions) {
        this.options = options;
        this.databasePath = options.databasePath ?? resolveOpencodeDatabasePath();
        this.intervalMs = options.intervalMs ?? TICK_INTERVAL_MS;
        this.terminalAgeMs = options.terminalAgeMs ?? TERMINAL_AGE_MS;
    }

    /**
     * Records that the ACP path showed the tool event `agentMessageId` at
     * the current time. The ACP path stores lifetime ids
     * `<agentToolCallId>#<uuid>`; the native id is recovered with
     * `parseToolCallLifetimeId`, with the bare id kept for pre-lifetime
     * shapes. Each distinct lifetime id is one occurrence of the native call
     * id: an assistant message that reuses the id makes the live path mint a
     * new lifetime id for the new call, while status ticks of one occurrence
     * repeat the same id and keep their first-seen time — the stored-row
     * match is the row nearest the moment the call was first shown.
     */
    markSeen(agentMessageId: string): void {
        const nativeCallId = parseToolCallLifetimeId(agentMessageId) ?? agentMessageId;
        let occurrences = this.shownOccurrences.get(nativeCallId);
        if (!occurrences) {
            occurrences = new Map();
            this.shownOccurrences.set(nativeCallId, occurrences);
        }
        if (!occurrences.has(agentMessageId)) {
            occurrences.set(agentMessageId, { firstSeenMs: (this.options.now ?? Date.now)() });
        }
    }

    /**
     * Records that an OpenCode rewind committed: OpenCode deleted the rewound
     * parts from its v2 storage, so this run's shown occurrences may include
     * ones whose part is gone. The next successful pass binds still-unbound
     * occurrences to the current rows first — an occurrence whose part
     * survived binds and keeps matching, and an occurrence first seen before
     * the commit may bind only rows created before the commit, so it cannot
     * take a row stored after the rewind — then retires the occurrences that
     * remain unbound and were first seen before the commit: their part no
     * longer exists, and keeping them would let a later call reusing the
     * native call id be swallowed by a stale occurrence instead of
     * backfilled. The pass runs once the runtime frees (the gate is blocked
     * until consumption finishes), so the pass sees the post-rewind storage.
     */
    noteRewindCommitted(): void {
        this.pendingRewindCommitMs = (this.options.now ?? Date.now)();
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
            // The window starts exactly at the attach moment: a part created
            // before this run attached may already be shown (the hub holds
            // earlier runs' cards), and re-emitting it would duplicate one.
            const windowStart = this.options.attachedAtMs;
            const rows = this.readToolParts(db, this.options.rootSessionId, windowStart);
            // A failed read is not an empty window: bound occurrences keep
            // their bindings and no retirement runs on it. The pending rewind
            // notice stays pending for the next pass.
            if (rows === null) return emitted;
            const rewindCommitMs = this.pendingRewindCommitMs;
            this.pendingRewindCommitMs = undefined;
            // Row indexes the live path's shown occurrences match by time:
            // those rows are already shown and must not be backfilled.
            const liveMatchedRows = this.matchLiveOccurrences(rows, rewindCommitMs);
            for (let index = 0; index < rows.length; index++) {
                if (await this.emitPart(db, rows[index]!, index, liveMatchedRows, windowStart, nowMs)) emitted++;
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
     * Null on a failed read — the caller skips the pass: an empty result and
     * a failed read are different facts, and retiring bound occurrences
     * whose parts "vanished" on a failed read would drop live matches.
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
     * The window row indexes that the live path's shown occurrences match,
     * by time. Per native call id, the candidate rows are the window rows
     * carrying that id that are neither already backfilled nor tracked for
     * backfill — those are known to be the other process's calls — nor bound
     * to a shown occurrence. The unbound occurrences are processed in
     * first-seen order; each takes the unmatched candidate row whose
     * `time_created` is nearest its first-seen time among the candidates
     * created at most `BIND_SKEW_MS` after the occurrence's first-seen time
     * — a row created later than the skew belongs to a different call and is
     * never a candidate for that occurrence — (ties: the earlier
     * `(time_created, ordinal)` row — the query's order makes that the
     * smaller candidate, so only a strictly nearer row replaces the current
     * best), and the match binds the occurrence to that row's part identity:
     * later passes keep the row for the occurrence instead of re-matching
     * it. Matched rows are skipped by the pass; every other terminal row
     * remains a backfill candidate. A row whose own `call_id` column differs
     * from the matched id (or carries no column value) never joins a match
     * pool; OpenCode's storage always keeps the column and the stored part
     * id equal, so this is a defensive path.
     *
     * Bound occurrences are retired when their part left the window: a
     * committed rewind deletes the rewound parts, and an occurrence whose
     * part is gone must stop suppressing the call id — otherwise a later
     * call reusing that id would be matched to the stale occurrence instead
     * of backfilled. When `rewindCommitMs` is set (a committed rewind the
     * launcher reported since the last pass), the binding above runs first
     * so an occurrence whose part survived the rewind stays matched — an
     * occurrence first seen before the commit may bind only rows created
     * before the commit, so it cannot take a post-rewind row and escape the
     * retirement below, leaving the post-rewind call swallowed by a stale
     * occurrence — and the occurrences that remain unbound and were first
     * seen before the commit are retired: their part was deleted, and a
     * surviving part would have bound them.
     */
    private matchLiveOccurrences(rows: ToolPartRow[], rewindCommitMs: number | undefined): Set<number> {
        const matched = new Set<number>();
        if (this.shownOccurrences.size === 0) return matched;
        // The window's rows by part identity: the bound occurrences' rows.
        const rowIndexByPartKey = new Map<string, number>();
        const rowsByCallId = new Map<string, number[]>();
        for (let index = 0; index < rows.length; index++) {
            const row = rows[index]!;
            const messageId = asString(row.message_id);
            const ordinal = typeof row.ordinal === 'number' ? row.ordinal : null;
            if (messageId !== null && ordinal !== null) {
                rowIndexByPartKey.set(partIdentityKey(messageId, ordinal), index);
            }
            const callId = asString(row.call_id);
            if (callId === null) continue;
            const indexes = rowsByCallId.get(callId);
            if (indexes) indexes.push(index);
            else rowsByCallId.set(callId, [index]);
        }
        // Retire bound occurrences whose part left the window; the surviving
        // bindings are the rows this pass skips.
        for (const [callId, occurrences] of this.shownOccurrences) {
            for (const [lifetimeId, occurrence] of occurrences) {
                if (occurrence.boundPartKey !== undefined && !rowIndexByPartKey.has(occurrence.boundPartKey)) {
                    occurrences.delete(lifetimeId);
                }
            }
            if (occurrences.size === 0) this.shownOccurrences.delete(callId);
        }
        for (const occurrences of this.shownOccurrences.values()) {
            for (const occurrence of occurrences.values()) {
                if (occurrence.boundPartKey === undefined) continue;
                const index = rowIndexByPartKey.get(occurrence.boundPartKey);
                if (index !== undefined) matched.add(index);
            }
        }
        for (const [callId, indexes] of rowsByCallId) {
            const occurrences = this.shownOccurrences.get(callId);
            if (!occurrences || occurrences.size === 0) continue;
            const boundPartKeys = new Set<string>();
            for (const occurrence of occurrences.values()) {
                if (occurrence.boundPartKey !== undefined) boundPartKeys.add(occurrence.boundPartKey);
            }
            const pool: Array<{ index: number; timeCreated: number }> = [];
            for (const index of indexes) {
                const row = rows[index]!;
                const messageId = asString(row.message_id);
                const ordinal = typeof row.ordinal === 'number' ? row.ordinal : null;
                if (messageId !== null && ordinal !== null) {
                    const key = partIdentityKey(messageId, ordinal);
                    if (this.backfilledParts.has(key) || this.backfillCalls.has(key)) continue;
                    // A bound occurrence keeps its row: it never re-matches,
                    // and no other occurrence may take the row.
                    if (boundPartKeys.has(key)) continue;
                }
                if (typeof row.time_created !== 'number') continue;
                pool.push({ index, timeCreated: row.time_created });
            }
            const unbound = [...occurrences.entries()]
                .filter(([, occurrence]) => occurrence.boundPartKey === undefined)
                .sort((a, b) => a[1].firstSeenMs - b[1].firstSeenMs);
            for (const [, occurrence] of unbound) {
                if (pool.length === 0) break;
                // Candidates for this occurrence: rows created within
                // BIND_SKEW_MS of its first-seen time (a row created later
                // belongs to a different call), and on a rewind-notice pass
                // for an occurrence first seen before the commit, only rows
                // created before the commit — a post-rewind row must stay
                // unbound so the occurrence retires and the row remains a
                // backfill candidate. Nearest-time choice and the earlier-row
                // tie rule are unchanged among the remaining candidates.
                let best = -1;
                let bestDistance = 0;
                for (let k = 0; k < pool.length; k++) {
                    const candidate = pool[k]!;
                    if (candidate.timeCreated > occurrence.firstSeenMs + BIND_SKEW_MS) continue;
                    if (rewindCommitMs !== undefined && occurrence.firstSeenMs < rewindCommitMs
                        && candidate.timeCreated >= rewindCommitMs) continue;
                    const distance = Math.abs(candidate.timeCreated - occurrence.firstSeenMs);
                    if (best === -1 || distance < bestDistance) {
                        best = k;
                        bestDistance = distance;
                    }
                }
                if (best === -1) continue;
                const bestIndex = pool[best]!.index;
                matched.add(bestIndex);
                // Bind the occurrence to the matched row's part identity:
                // the row stays with this occurrence on later passes, and a
                // rewind that deletes the row retires the occurrence instead
                // of freeing the row for a re-match.
                const bestRow = rows[bestIndex]!;
                const bestMessageId = asString(bestRow.message_id);
                const bestOrdinal = typeof bestRow.ordinal === 'number' ? bestRow.ordinal : null;
                if (bestMessageId !== null && bestOrdinal !== null) {
                    occurrence.boundPartKey = partIdentityKey(bestMessageId, bestOrdinal);
                }
                pool.splice(best, 1);
            }
        }
        if (rewindCommitMs !== undefined) {
            for (const [callId, occurrences] of this.shownOccurrences) {
                for (const [lifetimeId, occurrence] of occurrences) {
                    if (occurrence.boundPartKey === undefined && occurrence.firstSeenMs < rewindCommitMs) {
                        occurrences.delete(lifetimeId);
                    }
                }
                if (occurrences.size === 0) this.shownOccurrences.delete(callId);
            }
        }
        return matched;
    }

    /** Emits one eligible part; returns whether the hub confirmed it stored. */
    private async emitPart(db: ReconcilerDatabase, row: ToolPartRow, rowIndex: number, liveMatchedRows: Set<number>, windowStart: number, nowMs: number): Promise<boolean> {
        const timeCreated = typeof row.time_created === 'number' ? row.time_created : null;
        const timeUpdated = typeof row.time_updated === 'number' ? row.time_updated : null;
        if (timeCreated === null || timeUpdated === null) return false;
        if (timeCreated < windowStart) return false;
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
        if (payload.timeCreated < windowStart) return false;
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
            call = { lifetimeId: formatToolCallLifetimeId(nativeCallId), unconfirmedAttempts: 0, skipUntilMs: 0, sentLocalIds: new Set() };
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
            resultLocalId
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
