import { Database } from 'bun:sqlite'
import { randomUUID } from 'node:crypto'
import { chmodSync, closeSync, existsSync, mkdirSync, openSync } from 'node:fs'
import { dirname } from 'node:path'
import type { Metadata } from '@hapi/protocol/types'

import { MachineStore } from './machineStore'
import { MessageStore } from './messageStore'
import { addMessage } from './messages'
import { decodeMessageContent } from './contentCodec'
import { isUserInputMessage } from './sessionUserActivity'
import { clearCachedStatements } from './statementCache'
import { backfillLastUserMessageAt } from './sessionUserActivity'
import type { StoredMessage } from './types'
import { PushStore } from './pushStore'
import { FcmStore } from './fcmStore'
import { ScratchlistStore } from './scratchlistStore'
import { SessionJobsStore } from './sessionJobsStore'
import { SessionRedirectStore } from './sessionRedirectStore'
import { SessionStore } from './sessionStore'
import { UserStore } from './userStore'
import { PASSKEY_CREDENTIALS_TABLE_SQL, PasskeyStore } from './passkeyStore'
import { TurnStore } from './turnStore'
import { SESSION_RECEIPTS_TABLE_SQL, SessionReceiptStore } from './sessionReceipts'
import { UsageStore } from './usageStore'
import { WorkGraphStore } from './workGraphStore'
import {
    backfillMessageContentSearchLookup,
    backfillMessageContentSearchShortIndex,
    createMessageContentSearchTable,
    rebuildMessageContentSearch
} from './messageContentSearch'

export type {
    NativeDevicePlatform,
    StoredMachine,
    StoredMessage,
    MessageDeliveryState,
    StoredPushSubscription,
    StoredFcmDevice,
    StoredScratchlistEntry,
    StoredSessionJob,
    StoredSession,
    StoredUser,
    VersionedUpdateResult
} from './types'
export type { CancelQueuedMessageResult, LookupQueuedMessageResult } from './messages'
export { MachineStore } from './machineStore'
export { MessageStore } from './messageStore'
export { PushStore } from './pushStore'
export { FcmStore } from './fcmStore'
export { ScratchlistStore } from './scratchlistStore'
export { SessionJobsStore } from './sessionJobsStore'
export { SessionStore } from './sessionStore'
export { UserStore } from './userStore'
export { PasskeyStore } from './passkeyStore'
export type { StoredPasskeyCredential } from './passkeyStore'
export { SessionReceiptStore } from './sessionReceipts'
export type { StoredSessionReceipt } from './sessionReceipts'
export { TurnStore } from './turnStore'
export type { SessionTurn, SessionTurnEndReason, SessionTurnTrigger } from './turns'
export { UsageStore } from './usageStore'
export { WorkGraphStore } from './workGraphStore'
export {
    WorkGraphNotFoundError,
    WorkGraphPrincipalError,
    WorkGraphValidationError
} from './workGraph'

export const SCHEMA_VERSION: number = 43
const REQUIRED_TABLES = [
    'sessions',
    'machines',
    'messages',
    'message_content_search',
    'message_content_search_lookup',
    'message_content_search_short',
    'message_epochs',
    'users',
    'push_subscriptions',
    'fcm_devices',
    'session_scratchlist',
    'session_jobs',
    'usage_events',
    'usage_scan_state',
    'events',
    'event_links',
    'session_turns',
    'session_redirects',
    'passkey_credentials',
    'session_receipts'
] as const

export class Store {
    private db: Database
    private readonly _dbPath: string
    private closed: boolean = false

    readonly sessions: SessionStore
    readonly machines: MachineStore
    readonly messages: MessageStore
    readonly users: UserStore
    readonly passkeys: PasskeyStore
    readonly push: PushStore
    readonly fcm: FcmStore
    readonly sessionReceipts: SessionReceiptStore
    readonly scratchlist: ScratchlistStore
    readonly sessionJobs: SessionJobsStore
    readonly sessionRedirects: SessionRedirectStore
    readonly usage: UsageStore
    readonly turns: TurnStore
    readonly workGraph: WorkGraphStore

    /**
     * Filesystem path of the underlying SQLite database, or ':memory:' for
     * in-memory stores. Used by the legacy → ACP migrator (#824) to take a
     * backup before a bulk run; treat as read-only.
     */
    get dbPath(): string {
        return this._dbPath
    }

    constructor(dbPath: string) {
        this._dbPath = dbPath
        if (dbPath !== ':memory:' && !dbPath.startsWith('file::memory:')) {
            const dir = dirname(dbPath)
            mkdirSync(dir, { recursive: true, mode: 0o700 })
            try {
                chmodSync(dir, 0o700)
            } catch {
            }

            if (!existsSync(dbPath)) {
                try {
                    const fd = openSync(dbPath, 'a', 0o600)
                    closeSync(fd)
                } catch {
                }
            }
        }

        this.db = new Database(dbPath, { create: true, readwrite: true, strict: true })
        const { page_count: pageCount } = this.db.query('PRAGMA page_count').get() as { page_count: number }
        // Has to be set before the first write.
        if (pageCount === 0) this.db.exec('PRAGMA auto_vacuum = INCREMENTAL')
        this.db.exec('PRAGMA journal_mode = WAL')
        this.db.exec('PRAGMA synchronous = NORMAL')
        this.db.exec('PRAGMA foreign_keys = ON')
        this.db.exec('PRAGMA busy_timeout = 5000')
        this.initSchema()
        // Only in-flight usage scans need to distinguish display-order changes
        // from transcript rewrites. Valid persisted cursors move with append epochs.
        this.db.exec(`
            CREATE TEMP TABLE usage_append_epochs (
                session_id TEXT PRIMARY KEY,
                first_epoch INTEGER NOT NULL,
                last_epoch INTEGER NOT NULL
            );
            CREATE TEMP TRIGGER clear_usage_append_epochs AFTER DELETE ON main.sessions
            BEGIN
                DELETE FROM usage_append_epochs WHERE session_id = OLD.id;
            END;
        `)

        if (dbPath !== ':memory:' && !dbPath.startsWith('file::memory:')) {
            for (const path of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
                try {
                    chmodSync(path, 0o600)
                } catch {
                }
            }
        }

        this.sessions = new SessionStore(this.db)
        this.machines = new MachineStore(this.db)
        this.messages = new MessageStore(this.db)
        this.users = new UserStore(this.db)
        this.passkeys = new PasskeyStore(this.db)
        this.push = new PushStore(this.db)
        this.fcm = new FcmStore(this.db)
        this.sessionReceipts = new SessionReceiptStore(this.db)
        this.scratchlist = new ScratchlistStore(this.db)
        this.sessionJobs = new SessionJobsStore(this.db)
        this.sessionRedirects = new SessionRedirectStore(this.db)
        this.usage = new UsageStore(this.db)
        this.turns = new TurnStore(this.db)
        this.workGraph = new WorkGraphStore(this.db)
    }

    /**
     * Atomically records a CLI prompt-consumption acknowledgement and returns
     * the persisted session activity timestamp. A duplicate or sibling-stamped
     * acknowledgement leaves the session untouched while returning its existing
     * timestamp for replay-safe in-memory cache synchronization.
     * `activityAt` defaults to `invokedAt`; it advances session activity at
     * the acknowledgement time, whatever the row's transcript position.
     */
    recordMessagesConsumed(
        sessionId: string,
        localIds: string[],
        invokedAt: number,
        namespace: string,
        options?: { agentDelivered?: boolean; joinedTurn?: boolean; activityAt?: number }
    ): { updatedAt: number; consumed: number } {
        const activityAt = options?.activityAt ?? invokedAt
        return this.db.transaction(() => {
            // Which of these rows are actually the operator's prompts? Agent
            // OUTPUT also carries local ids and emits `messages-consumed`
            // (OpenCode compaction summaries via `sendAgentMessage`), and
            // counting those as a delivered reply cleared a live blocker.
            const placeholders = localIds.map(() => '?').join(', ')
            const pending = localIds.length === 0
                ? []
                : this.db.prepare(
                    `SELECT content FROM messages
                     WHERE session_id = ? AND local_id IN (${placeholders})
                       AND invoked_at IS NULL`
                ).all(sessionId, ...localIds) as Array<{ content: string | Uint8Array }>
            const operatorPrompts = pending.filter(
                (row) => isUserInputMessage(decodeMessageContent(row.content))
            ).length
            const changes = this.messages.markMessagesInvoked(sessionId, localIds, invokedAt, options)
            if (changes > 0) {
                this.sessions.touchSessionUpdatedAt(sessionId, activityAt, namespace)
            }

            const session = this.sessions.getSessionByNamespace(sessionId, namespace)
            if (!session) {
                throw new Error('session not found after messages-consumed transition')
            }
            if (changes > 0 && session.updatedAt < activityAt) {
                throw new Error('session activity was not persisted after messages-consumed transition')
            }

            // `consumed` is 0 for a replayed acknowledgement or unknown local
            // ids: nothing reached the agent, so callers must not treat it as
            // a delivery (#1717).
            // `consumed` counts only operator prompts: a replayed ack, unknown
            // local ids, and agent output all deliver nothing (#1717).
            return {
                updatedAt: session.updatedAt,
                consumed: operatorPrompts
            }
        })()
    }

    /** Persist a steer delivery state before/after the native request. */
    recordSteerDeliveryState(
        sessionId: string,
        localIds: string[],
        state: 'queued' | 'dispatching' | 'indeterminate',
        namespace: string
    ): boolean {
        return this.db.transaction(() => {
            const changes = this.messages.setMessagesDeliveryState(sessionId, localIds, state)
            const now = Date.now()
            if (changes > 0) {
                this.sessions.touchSessionUpdatedAt(sessionId, now, namespace)
            }
            const session = this.sessions.getSessionByNamespace(sessionId, namespace)
            if (!session) {
                throw new Error('session not found after steer delivery transition')
            }
            return changes > 0
        })()
    }

    /** Persist an ambiguous agent steer without stamping it delivered. */
    recordMessagesIndeterminate(
        sessionId: string,
        localIds: string[],
        namespace: string
    ): number {
        return this.db.transaction(() => {
            const changes = this.messages.markMessagesIndeterminate(sessionId, localIds)
            const now = Date.now()
            if (changes > 0) {
                this.sessions.touchSessionUpdatedAt(sessionId, now, namespace)
            }
            const session = this.sessions.getSessionByNamespace(sessionId, namespace)
            if (!session) {
                throw new Error('session not found after indeterminate transition')
            }
            return session.updatedAt
        })()
    }

    /** Resolve a durable OpenCode clear reservation and insert in one SQLite transaction. */
    addMessageForCurrentSession(
        sessionId: string,
        content: unknown,
        localId?: string,
        scheduledAt?: number | null
    ): { sessionId: string; message: StoredMessage; inserted: boolean } {
        return this.db.transaction(() => {
            const row = this.db.prepare('SELECT namespace, metadata FROM sessions WHERE id = ?').get(sessionId) as { namespace: string; metadata: string | null } | undefined
            if (!row) throw new Error('Message source session not found')
            let targetSessionId = sessionId
            if (row?.metadata) {
                const metadata = JSON.parse(row.metadata) as { opencodeClearOperation?: { replacementSessionId?: string; state?: string }, supersededBySessionId?: string }
                targetSessionId = metadata.supersededBySessionId
                    ?? (metadata.opencodeClearOperation?.state !== 'aborted'
                        ? metadata.opencodeClearOperation?.replacementSessionId
                        : undefined)
                    ?? sessionId
            }
            if (targetSessionId !== sessionId) {
                const target = this.db.prepare('SELECT 1 FROM sessions WHERE id = ? AND namespace = ?')
                    .get(targetSessionId, row.namespace)
                if (!target) throw new Error('OpenCode clear redirect target is unavailable in the source namespace')
            }
            const alreadyExists = localId
                ? Boolean(this.db.prepare('SELECT 1 FROM messages WHERE session_id = ? AND local_id = ? LIMIT 1')
                    .get(targetSessionId, localId))
                : false
            return {
                sessionId: targetSessionId,
                message: addMessage(this.db, targetSessionId, content, localId, scheduledAt),
                inserted: !alreadyExists
            }
        })()
    }

    /** Durable delivery gate for a preallocated replacement owned by an unfinished clear. */
    isOpenCodeClearDeliveryGated(sessionId: string): boolean {
        const target = this.db.prepare('SELECT namespace FROM sessions WHERE id = ?')
            .get(sessionId) as { namespace: string } | undefined
        if (!target) return false
        const rows = this.db.prepare('SELECT metadata FROM sessions WHERE namespace = ? AND metadata IS NOT NULL')
            .all(target.namespace) as Array<{ metadata: string }>
        return rows.some((row) => {
            try {
                const operation = (JSON.parse(row.metadata) as {
                    opencodeClearOperation?: { replacementSessionId?: string; state?: string }
                }).opencodeClearOperation
                return operation?.replacementSessionId === sessionId
                    && operation.state !== 'completed'
                    && operation.state !== 'aborted'
            } catch {
                return false
            }
        })
    }

    abortOpenCodeClearOperation(
        sessionId: string,
        replacementSessionId: string,
        metadata: Metadata,
        expectedVersion: number,
        namespace: string,
        expected?: { replacementSessionId: string; state: string; requireInactive?: boolean }
    ) {
        return this.db.transaction(() => {
            const current = this.sessions.getSessionByNamespace(sessionId, namespace)
            const operation = current?.metadata && typeof current.metadata === 'object'
                ? (current.metadata as { opencodeClearOperation?: { replacementSessionId?: string; state?: string } }).opencodeClearOperation
                : undefined
            if (expected && (!current
                || (expected.requireInactive === true && current.active)
                || operation?.replacementSessionId !== expected.replacementSessionId
                || operation.state !== expected.state)) {
                return { result: 'version-mismatch' as const }
            }
            if (!current || !metadata.opencodeClearOperation) return { result: 'error' as const }
            if (current.metadataVersion !== expectedVersion) {
                return { result: 'version-mismatch' as const, version: current.metadataVersion, value: current.metadata }
            }

            const movedMessages = this.messages.moveUninvokedMessages(replacementSessionId, sessionId)
            const result = this.sessions.updateSessionMetadata(sessionId, {
                ...metadata,
                opencodeClearOperation: {
                    ...metadata.opencodeClearOperation,
                    abortInvalidationPending: movedMessages > 0 ? true : undefined
                }
            }, expectedVersion, namespace, { touchUpdatedAt: false })
            if (result.result !== 'success') throw new Error('Could not persist the OpenCode clear abort')
            return result
        })()
    }

    takeOpenCodeClearAbortInvalidation(sessionId: string, replacementSessionId: string, namespace: string): boolean {
        return this.db.transaction(() => {
            const current = this.sessions.getSessionByNamespace(sessionId, namespace)
            const metadata = current?.metadata as Metadata | null | undefined
            const operation = metadata?.opencodeClearOperation
            if (!current || operation?.state !== 'aborted'
                || operation.replacementSessionId !== replacementSessionId
                || !operation.abortInvalidationPending) return false

            const result = this.sessions.updateSessionMetadata(sessionId, {
                ...metadata,
                opencodeClearOperation: { ...operation, abortInvalidationPending: undefined }
            }, current.metadataVersion, namespace, { touchUpdatedAt: false })
            if (result.result !== 'success') throw new Error('Could not claim the OpenCode clear abort invalidation')
            return true
        })()
    }

    transitionOpenCodeClearOperation(
        sessionId: string,
        metadata: unknown,
        expectedVersion: number,
        namespace: string,
        expected: { replacementSessionId: string; state: string }
    ) {
        return this.db.transaction(() => {
            const current = this.sessions.getSessionByNamespace(sessionId, namespace)
            const operation = current?.metadata && typeof current.metadata === 'object'
                ? (current.metadata as { opencodeClearOperation?: { replacementSessionId?: string; state?: string } }).opencodeClearOperation
                : undefined
            if (!current
                || operation?.replacementSessionId !== expected.replacementSessionId
                || operation.state !== expected.state) {
                return { result: 'version-mismatch' as const }
            }
            return this.sessions.updateSessionMetadata(sessionId, metadata, expectedVersion, namespace, { touchUpdatedAt: false })
        })()
    }

    /**
     * Run `fn` in one SQLite transaction. Nested `runInTransaction` calls
     * become savepoints (bun:sqlite). Throw to roll back.
     */
    runInTransaction<T>(fn: () => T): T {
        return this.db.transaction(fn)()
    }

    freePageCount(): number {
        return (this.db.query('PRAGMA freelist_count').get() as { freelist_count: number }).freelist_count
    }

    /** Moves up to `pages` free pages off the end of the file; false when there was nothing to do. */
    releaseFreePages(pages: number): boolean {
        const before = this.freePageCount()
        this.db.exec(`PRAGMA incremental_vacuum(${pages})`)
        return this.freePageCount() < before
    }

    /** The file only gets smaller when the WAL is written back to it. */
    checkpoint(): boolean {
        // Do not wait for readers on the hub thread. A busy checkpoint is
        // retried on the next maintenance tick, even with an empty freelist.
        this.db.exec('PRAGMA busy_timeout = 0')
        try {
            const result = this.db.query('PRAGMA wal_checkpoint(TRUNCATE)').get() as { busy: number }
            return result.busy === 0
        } finally {
            this.db.exec('PRAGMA busy_timeout = 5000')
        }
    }

    close(): void {
        if (this.closed) return
        clearCachedStatements(this.db)
        this.db.close()
        this.closed = true

        // Bun's SQLite close uses sqlite3_close_v2 by default, so prepared
        // statements that are already unreachable may keep the underlying file
        // handle alive until the next GC cycle. Windows refuses to remove a
        // directory while those SQLite WAL/SHM handles are still pending.
        if (process.platform === 'win32') {
            Bun.gc(true)
        }
    }

    private initSchema(): void {
        const currentVersion = this.getUserVersion()

        if (currentVersion === SCHEMA_VERSION) {
            this.assertRequiredTablesPresent()
            this.ensureUsageScanParserVersion()
            this.ensureUninvokedLocalMessageIndex()
            return
        }

        if (currentVersion === 0 && !this.hasAnyUserTables()) {
            this.createSchema()
            this.finishSchemaUpgrade()
            return
        }

        // Run the same migration steps on unversioned databases after
        // checking for the legacy machine schema.
        const stepMigrations: Record<number, () => void> = {
            1: () => this.migrateFromV1ToV2(currentVersion === 0),
            2: () => this.migrateFromV2ToV3(),
            3: () => this.migrateFromV3ToV4(),
            4: () => this.migrateFromV4ToV5(),
            5: () => this.migrateFromV5ToV6(),
            6: () => this.migrateFromV6ToV7(),
            7: () => this.migrateFromV7ToV8(),
            8: () => this.migrateFromV8ToV9(),
            9: () => this.migrateFromV9ToV10(),
            10: () => this.migrateFromV10ToV11(),
            11: () => this.migrateFromV11ToV12(),
            12: () => this.migrateFromV12ToV13(),
            13: () => this.migrateFromV13ToV14(),
            14: () => this.migrateFromV14ToV15(),
            15: () => this.migrateFromV15ToV16(),
            16: () => this.migrateFromV16ToV17(),
            17: () => this.migrateFromV17ToV18(),
            18: () => this.migrateFromV18ToV19(),
            19: () => this.migrateFromV19ToV20(),
            20: () => this.migrateFromV20ToV21(),
            // Upstream #1115 dual-pin at v21→v22; #1467 A2A events at v22→v23;
            // iOS push_key at v23→v24; steer delivery_state at v24→v25;
            // immediate-queue heartbeat index at v25→v26;
            // upstream future-scheduled index at v26→v27;
            // upstream session_turns at v27→v28; last_user_message_at at v28→v29;
            // upstream read-state at v29→v30;
            // #1404 session_jobs at v31→v32 (after upstream FTS v30→v31); run_id fence at v32→v33;
            // #1489 wake-on-terminal at v33→v34; session_redirects at v34→v35;
            // passkey_credentials at v35→v36; null run_id backfill at v36→v37;
            // upstream per-device push preferences_json at v37→v38, upstream
            // session receipts at v38→v39 — kept at THEIR real, already-deployed
            // slots. #1717 blocker-footer identity hardening is appended after
            // at v39→v40/v40→v41/v41→v42: a database that reached v39 via plain
            // upstream main (no #1717) must run push-prefs and receipts at the
            // same version numbers upstream itself used, or an existing v39 row
            // skips straight past them when this PR's build upgrades it (a real
            // Blocker — tiann/hapi#2520 review, 2026-12-08).
            // (jobs remapped again after upstream took 28/29/30).
            21: () => this.migrateFromV21ToV22(),
            22: () => this.migrateFromV22ToV23(),
            23: () => this.migrateFromV23ToV24(),
            24: () => this.migrateFromV24ToV25(),
            25: () => this.migrateFromV25ToV26(),
            26: () => this.migrateFromV26ToV27(),
            27: () => this.migrateFromV27ToV28(),
            28: () => this.migrateFromV28ToV29(),
            29: () => this.migrateFromV29ToV30(),
            30: () => this.migrateFromV30ToV31(),
            31: () => this.migrateFromV31ToV32(),
            32: () => this.migrateFromV32ToV33(),
            33: () => this.migrateFromV33ToV34(),
            34: () => this.migrateFromV34ToV35(),
            35: () => this.migrateFromV35ToV36(),
            36: () => this.migrateFromV36ToV37(),
            // Upstream's own real slots — unchanged from main.
            37: () => this.migrateFromV37ToV38(),
            38: () => this.migrateFromV38ToV39(),
            // #1717 blocker-footer identity hardening, appended after upstream's
            // v37→v38/v38→v39 rather than displacing them.
            39: () => this.migrateFromV39ToV40(),
            40: () => this.migrateFromV40ToV41(),
            41: () => this.migrateFromV41ToV42(),
            42: () => this.migrateFromV42ToV43(),
        }

        if (currentVersion !== 0 && (currentVersion > SCHEMA_VERSION || !stepMigrations[currentVersion])) {
            throw this.buildSchemaMismatchError(currentVersion)
        }

        const versions = `v${currentVersion} to v${SCHEMA_VERSION}`
        console.log(`[Store] Migrating database schema from ${versions}...`)
        if (currentVersion === 0) {
            this.migrateLegacySchemaIfNeeded()
            // Patch existing legacy tables before createSchema builds indexes
            // that depend on newer columns and creates any missing tables.
            for (let v = 1; v < SCHEMA_VERSION; v++) {
                stepMigrations[v]?.()
            }
            this.createSchema()
            this.finishSchemaUpgrade()
        } else {
            // A v26 database predates all three derived-index refinements. Create
            // the final schema and rebuild once instead of running the v26→v27
            // rebuild, v28→v29 short-index backfill, and v29→v30 rebuild in turn.
            // Keep the individual steps for databases that resume from an
            // intermediate schema version after an interrupted upgrade.
            if (currentVersion === 26) {
                this.migrateFromV26ToV30()
            }
            this.runStepMigrations(stepMigrations, currentVersion === 26 ? 29 : currentVersion, currentVersion)
        }
        console.log(`[Store] Database schema migration complete (${versions}).`)
    }

    /**
     * Runs every step from `from` up to SCHEMA_VERSION, then stamps the
     * version. The fast path from v26 joins the same ladder at 29: a list of
     * steps written out beside it would stop short of whatever is added
     * after it, and a database coming from v26 would be stamped with the new
     * version without the tables the last step adds.
     */
    private runStepMigrations(steps: Record<number, () => void>, from: number, found: number): void {
        for (let v = from; v < SCHEMA_VERSION; v++) {
            const step = steps[v]
            if (!step) throw this.buildSchemaMismatchError(found)
            step()
        }
        this.finishSchemaUpgrade()
    }

    /**
     * Stamps SCHEMA_VERSION, once every table this build opens exists: a
     * version is never stamped for a schema that was not reached. An upgrade
     * that stopped short, or a fresh schema missing a table, would otherwise
     * start without it and fail later, at the first query that names it.
     * Every path that stamps the version goes through here.
     */
    private finishSchemaUpgrade(): void {
        this.assertRequiredTablesPresent()
        this.ensureUsageScanParserVersion()
        this.ensureUninvokedLocalMessageIndex()
        this.setUserVersion(SCHEMA_VERSION)
    }

    private createSchema(): void {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS sessions (
                id TEXT PRIMARY KEY,
                tag TEXT,
                namespace TEXT NOT NULL DEFAULT 'default',
                machine_id TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                last_user_message_at INTEGER,
                content_revision INTEGER NOT NULL DEFAULT 0,
                read_revision INTEGER NOT NULL DEFAULT 0,
                read_state_version INTEGER NOT NULL DEFAULT 0,
                manual_unread INTEGER NOT NULL DEFAULT 0,
                metadata TEXT,
                metadata_version INTEGER DEFAULT 1,
                agent_state TEXT,
                agent_state_version INTEGER DEFAULT 1,
                model TEXT,
                model_reasoning_effort TEXT,
                effort TEXT,
                service_tier TEXT,
                todos TEXT,
                todos_updated_at INTEGER,
                team_state TEXT,
                team_state_updated_at INTEGER,
                pinned INTEGER NOT NULL DEFAULT 0,
                global_pinned INTEGER NOT NULL DEFAULT 0,
                last_notify_status TEXT,
                last_notify_at INTEGER,
                last_notify_note TEXT,
                last_notify_cleared_at INTEGER,
                last_notify_received_at INTEGER,
                last_notify_cleared_author_at INTEGER,
                last_notify_updated_at INTEGER,
                blocked_ack_at INTEGER,
                blocked_ack_reason TEXT,
                blocked_ack_key TEXT,
                active INTEGER DEFAULT 0,
                active_at INTEGER,
                seq INTEGER DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS idx_sessions_tag ON sessions(tag);
            CREATE INDEX IF NOT EXISTS idx_sessions_tag_namespace ON sessions(tag, namespace);

            CREATE TABLE IF NOT EXISTS machines (
                id TEXT PRIMARY KEY,
                namespace TEXT NOT NULL DEFAULT 'default',
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                metadata TEXT,
                metadata_version INTEGER DEFAULT 1,
                runner_state TEXT,
                runner_state_version INTEGER DEFAULT 1,
                active INTEGER DEFAULT 0,
                active_at INTEGER,
                seq INTEGER DEFAULT 0
            );
            CREATE INDEX IF NOT EXISTS idx_machines_namespace ON machines(namespace);

            CREATE TABLE IF NOT EXISTS messages (
                content_revision INTEGER NOT NULL DEFAULT 0,
                id TEXT PRIMARY KEY,
                session_id TEXT NOT NULL,
                content TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                seq INTEGER NOT NULL,
                local_id TEXT,
                invoked_at INTEGER,
                received_at INTEGER,
                agent_delivered INTEGER,
                joined_turn INTEGER,
                swept_at INTEGER,
                scheduled_at INTEGER,
                delivery_state TEXT NOT NULL DEFAULT 'queued',
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id, seq);
            CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_local_id ON messages(session_id, local_id) WHERE local_id IS NOT NULL;
            CREATE INDEX IF NOT EXISTS idx_messages_session_position
                ON messages(session_id, COALESCE(invoked_at, created_at) DESC, seq DESC);
            CREATE INDEX IF NOT EXISTS idx_messages_scheduled_pending
                ON messages(scheduled_at)
                WHERE scheduled_at IS NOT NULL AND invoked_at IS NULL;
            CREATE INDEX IF NOT EXISTS idx_messages_immediate_queued
                ON messages(session_id, seq)
                WHERE invoked_at IS NULL
                  AND local_id IS NOT NULL
                  AND scheduled_at IS NULL
                  AND delivery_state = 'queued';
            CREATE INDEX IF NOT EXISTS idx_messages_future_scheduled_queued
                ON messages(session_id, scheduled_at)
                WHERE invoked_at IS NULL
                  AND local_id IS NOT NULL
                  AND scheduled_at IS NOT NULL
                  AND delivery_state = 'queued';

            CREATE TABLE IF NOT EXISTS message_epochs (
                session_id TEXT PRIMARY KEY,
                epoch INTEGER NOT NULL DEFAULT 0,
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                platform TEXT NOT NULL,
                platform_user_id TEXT NOT NULL,
                namespace TEXT NOT NULL DEFAULT 'default',
                created_at INTEGER NOT NULL,
                UNIQUE(platform, platform_user_id)
            );
            CREATE INDEX IF NOT EXISTS idx_users_platform ON users(platform);
            CREATE INDEX IF NOT EXISTS idx_users_platform_namespace ON users(platform, namespace);

            CREATE TABLE IF NOT EXISTS push_subscriptions (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                namespace TEXT NOT NULL,
                endpoint TEXT NOT NULL,
                p256dh TEXT NOT NULL,
                auth TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                UNIQUE(namespace, endpoint)
            );
            CREATE INDEX IF NOT EXISTS idx_push_subscriptions_namespace ON push_subscriptions(namespace);

            CREATE TABLE IF NOT EXISTS fcm_devices (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                namespace TEXT NOT NULL,
                token TEXT NOT NULL,
                platform TEXT NOT NULL,
                device_id TEXT NOT NULL,
                push_key TEXT,
                preferences_json TEXT,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                UNIQUE(namespace, device_id, platform)
            );
            CREATE INDEX IF NOT EXISTS idx_fcm_devices_namespace ON fcm_devices(namespace);
            CREATE INDEX IF NOT EXISTS idx_fcm_devices_token ON fcm_devices(token);

            CREATE TABLE IF NOT EXISTS session_scratchlist (
                session_id TEXT NOT NULL,
                entry_id TEXT NOT NULL,
                text TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                attachments TEXT DEFAULT NULL,
                PRIMARY KEY (session_id, entry_id),
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_session_scratchlist_session_created
                ON session_scratchlist(session_id, created_at DESC);

            CREATE TABLE IF NOT EXISTS session_jobs (
                session_id TEXT NOT NULL,
                job_key TEXT NOT NULL,
                label TEXT NOT NULL,
                status TEXT NOT NULL,
                done REAL,
                total REAL,
                remaining REAL,
                unit TEXT,
                detail TEXT,
                run_id TEXT,
                wake_on_terminal INTEGER NOT NULL DEFAULT 0,
                wake_prompt TEXT,
                wake_emitted_run_id TEXT,
                heartbeat_at INTEGER NOT NULL,
                started_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (session_id, job_key),
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_session_jobs_session_status_updated
                ON session_jobs(session_id, status, updated_at DESC);

            CREATE TABLE IF NOT EXISTS session_redirects (
                old_id TEXT PRIMARY KEY,
                new_id TEXT NOT NULL,
                namespace TEXT NOT NULL,
                created_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_session_redirects_namespace_new
                ON session_redirects(namespace, new_id);

            ${PASSKEY_CREDENTIALS_TABLE_SQL}


            ${SESSION_RECEIPTS_TABLE_SQL}

            CREATE TABLE IF NOT EXISTS usage_events (
                session_id TEXT NOT NULL,
                source_key TEXT NOT NULL,
                source_seq INTEGER NOT NULL,
                created_at INTEGER NOT NULL,
                agent TEXT NOT NULL,
                model TEXT,
                kind TEXT NOT NULL CHECK (kind IN ('delta', 'cumulative')),
                input_tokens INTEGER NOT NULL DEFAULT 0,
                output_tokens INTEGER NOT NULL DEFAULT 0,
                cache_read_tokens INTEGER NOT NULL DEFAULT 0,
                cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
                last_input_tokens INTEGER,
                last_output_tokens INTEGER,
                last_cache_read_tokens INTEGER,
                last_cache_creation_tokens INTEGER,
                PRIMARY KEY (session_id, source_key),
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_usage_events_session_created
                ON usage_events(session_id, created_at, source_seq);
            CREATE INDEX IF NOT EXISTS idx_usage_events_created
                ON usage_events(created_at);

            CREATE TABLE IF NOT EXISTS usage_scan_state (
                session_id TEXT PRIMARY KEY,
                message_epoch INTEGER NOT NULL DEFAULT 0,
                last_seq INTEGER NOT NULL DEFAULT 0,
                parser_version INTEGER NOT NULL DEFAULT 2,
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            );

            CREATE TABLE IF NOT EXISTS events (
                id TEXT PRIMARY KEY,
                ts INTEGER NOT NULL,
                source_kind TEXT NOT NULL,
                source_ref TEXT NOT NULL,
                sink_kind TEXT,
                sink_ref TEXT,
                event_type TEXT NOT NULL,
                summary TEXT,
                payload_json TEXT,
                artifact_refs TEXT NOT NULL DEFAULT '[]',
                tags TEXT NOT NULL DEFAULT '[]',
                related_session_id TEXT,
                related_event_id TEXT,
                provenance TEXT,
                idempotency_key TEXT,
                dedupe_key TEXT,
                confidence REAL,
                severity TEXT,
                expires_at INTEGER,
                namespace TEXT NOT NULL,
                principal_json TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_events_namespace_ts
                ON events(namespace, ts DESC);
            CREATE INDEX IF NOT EXISTS idx_events_namespace_related_session
                ON events(namespace, related_session_id, ts DESC);
            CREATE INDEX IF NOT EXISTS idx_events_namespace_expires
                ON events(namespace, expires_at);
            CREATE UNIQUE INDEX IF NOT EXISTS idx_events_namespace_idempotency
                ON events(namespace, idempotency_key)
                WHERE idempotency_key IS NOT NULL;

            CREATE TABLE IF NOT EXISTS event_links (
                id TEXT PRIMARY KEY,
                from_event_id TEXT NOT NULL,
                to_event_id TEXT NOT NULL,
                relation_type TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                metadata_json TEXT,
                namespace TEXT NOT NULL,
                FOREIGN KEY (from_event_id) REFERENCES events(id) ON DELETE CASCADE,
                FOREIGN KEY (to_event_id) REFERENCES events(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_event_links_namespace_from
                ON event_links(namespace, from_event_id);
            CREATE INDEX IF NOT EXISTS idx_event_links_namespace_to
                ON event_links(namespace, to_event_id);

            CREATE TABLE IF NOT EXISTS session_turns (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL,
                namespace TEXT NOT NULL,
                started_at INTEGER NOT NULL,
                ended_at INTEGER,
                end_reason TEXT,
                started_by TEXT NOT NULL,
                recover_until INTEGER,
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_session_turns_namespace_started
                ON session_turns(namespace, started_at);
            CREATE INDEX IF NOT EXISTS idx_session_turns_session_started
                ON session_turns(session_id, started_at);
            CREATE UNIQUE INDEX IF NOT EXISTS idx_session_turns_one_open
                ON session_turns(session_id)
                WHERE ended_at IS NULL;
        `)
        createMessageContentSearchTable(this.db)
    }

    private migrateLegacySchemaIfNeeded(): void {
        const columns = this.getMachineColumnNames()
        if (columns.size === 0) {
            return
        }

        const hasDaemon = columns.has('daemon_state') || columns.has('daemon_state_version')
        const hasRunner = columns.has('runner_state') || columns.has('runner_state_version')

        if (hasDaemon && hasRunner) {
            throw new Error('SQLite schema has both daemon_state and runner_state columns in machines; manual cleanup required.')
        }

        if (hasDaemon && !hasRunner) {
            this.migrateFromV1ToV2()
        }
    }

    private migrateFromV1ToV2(legacy: boolean = false): void {
        const columns = this.getMachineColumnNames()
        if (columns.size === 0) {
            // In the legacy branch the table may not exist yet — createSchema
            // will build the up-to-date one.  When invoked from the regular
            // upgrade path (user_version >= 1), missing the machines table is
            // still an error.
            if (legacy) return
            throw new Error('SQLite schema missing machines table for v1 to v2 migration.')
        }

        const hasDaemon = columns.has('daemon_state') && columns.has('daemon_state_version')
        const hasRunner = columns.has('runner_state') && columns.has('runner_state_version')

        if (hasRunner && !hasDaemon) {
            return
        }

        if (!hasDaemon) {
            if (legacy) return
            throw new Error('SQLite schema missing daemon_state columns for v1 to v2 migration.')
        }

        try {
            this.db.exec('BEGIN')
            this.db.exec('ALTER TABLE machines RENAME COLUMN daemon_state TO runner_state')
            this.db.exec('ALTER TABLE machines RENAME COLUMN daemon_state_version TO runner_state_version')
            this.db.exec('COMMIT')
            return
        } catch (error) {
            this.db.exec('ROLLBACK')
        }

        try {
            this.db.exec('BEGIN')
            this.db.exec(`
                CREATE TABLE machines_new (
                    id TEXT PRIMARY KEY,
                    namespace TEXT NOT NULL DEFAULT 'default',
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL,
                    metadata TEXT,
                    metadata_version INTEGER DEFAULT 1,
                    runner_state TEXT,
                    runner_state_version INTEGER DEFAULT 1,
                    active INTEGER DEFAULT 0,
                    active_at INTEGER,
                    seq INTEGER DEFAULT 0
                );
            `)
            this.db.exec(`
                INSERT INTO machines_new (
                    id, namespace, created_at, updated_at,
                    metadata, metadata_version,
                    runner_state, runner_state_version,
                    active, active_at, seq
                )
                SELECT id, namespace, created_at, updated_at,
                       metadata, metadata_version,
                       daemon_state, daemon_state_version,
                       active, active_at, seq
                FROM machines;
            `)
            this.db.exec('DROP TABLE machines')
            this.db.exec('ALTER TABLE machines_new RENAME TO machines')
            this.db.exec('CREATE INDEX IF NOT EXISTS idx_machines_namespace ON machines(namespace)')
            this.db.exec('COMMIT')
        } catch (error) {
            this.db.exec('ROLLBACK')
            const message = error instanceof Error ? error.message : String(error)
            throw new Error(`SQLite schema migration v1->v2 failed: ${message}`)
        }
    }

    private migrateFromV2ToV3(): void {
        return
    }

    private migrateFromV3ToV4(): void {
        const columns = this.getSessionColumnNames()
        // When the legacy branch invokes the full step ladder, an upstream-only
        // DB may not have the sessions table yet — createSchema runs after the
        // ladder.  Skip ALTERs in that case; createSchema will build the table
        // with the up-to-date columns.
        if (columns.size === 0) return
        if (!columns.has('team_state')) {
            this.db.exec('ALTER TABLE sessions ADD COLUMN team_state TEXT')
        }
        if (!columns.has('team_state_updated_at')) {
            this.db.exec('ALTER TABLE sessions ADD COLUMN team_state_updated_at INTEGER')
        }
    }

    private migrateFromV4ToV5(): void {
        const columns = this.getSessionColumnNames()
        if (columns.size === 0) return
        if (!columns.has('model')) {
            this.db.exec('ALTER TABLE sessions ADD COLUMN model TEXT')
        }
    }

    private migrateFromV5ToV6(): void {
        const columns = this.getSessionColumnNames()
        if (columns.size === 0) return
        if (!columns.has('effort')) {
            this.db.exec('ALTER TABLE sessions ADD COLUMN effort TEXT')
        }
    }

    private migrateFromV6ToV7(): void {
        const columns = this.getSessionColumnNames()
        if (columns.size === 0) return
        if (!columns.has('model_reasoning_effort')) {
            this.db.exec('ALTER TABLE sessions ADD COLUMN model_reasoning_effort TEXT')
        }
    }

    private migrateFromV7ToV8(): void {
        const columns = this.getMessageColumnNames()
        if (columns.size === 0) {
            // No messages table yet — createSchema will build the up-to-date one.
            return
        }
        if (!columns.has('invoked_at')) {
            this.db.exec('ALTER TABLE messages ADD COLUMN invoked_at INTEGER')
        }
        // Idempotent (WHERE invoked_at IS NULL); safe to re-run if a previous attempt
        // crashed between ALTER and UPDATE before user_version was bumped.
        this.db.exec('UPDATE messages SET invoked_at = created_at WHERE invoked_at IS NULL')
        // Position index for byPosition pagination — idempotent via IF NOT EXISTS.
        this.db.exec(`
            CREATE INDEX IF NOT EXISTS idx_messages_session_position
                ON messages(session_id, COALESCE(invoked_at, created_at) DESC, seq DESC)
        `)
    }

    private migrateFromV8ToV9(): void {
        const columns = this.getMessageColumnNames()
        if (columns.size === 0) {
            // No messages table yet — createSchema will build the up-to-date one.
            return
        }
        if (!columns.has('scheduled_at')) {
            this.db.exec('ALTER TABLE messages ADD COLUMN scheduled_at INTEGER')
        }
        // Partial index for efficient mature scheduled message lookup.
        // Idempotent via IF NOT EXISTS.
        this.db.exec(`
            CREATE INDEX IF NOT EXISTS idx_messages_scheduled_pending
                ON messages(scheduled_at)
                WHERE scheduled_at IS NOT NULL AND invoked_at IS NULL
        `)
    }

    private migrateFromV9ToV10(): void {
        const columns = this.getSessionColumnNames()
        if (columns.size === 0) return
        if (!columns.has('service_tier')) {
            this.db.exec('ALTER TABLE sessions ADD COLUMN service_tier TEXT')
        }
    }

    private migrateFromV10ToV11(): void {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS fcm_devices (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                namespace TEXT NOT NULL,
                token TEXT NOT NULL,
                platform TEXT NOT NULL,
                device_id TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                UNIQUE(namespace, device_id, platform)
            );
            CREATE INDEX IF NOT EXISTS idx_fcm_devices_namespace ON fcm_devices(namespace);
            CREATE INDEX IF NOT EXISTS idx_fcm_devices_token ON fcm_devices(token);
        `)
    }

    /**
     * tiann/hapi#893 (scratchlist v2): introduce the per-session
     * `session_scratchlist` typed table. Upstream main took V10→V11 for
     * `fcm_devices`; scratchlist is V11→V12.
     *
     * Idempotent via `CREATE TABLE IF NOT EXISTS` + `CREATE INDEX IF NOT
     * EXISTS`. Cascade-delete from `sessions(id)` handles delete-session
     * cleanup. No data backfill: the web client's first-run migration
     * pushes any existing `localStorage` entries up via REST.
     *
     * Rollback: `DROP TABLE session_scratchlist; PRAGMA user_version = 11;`
     */
    private migrateFromV11ToV12(): void {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS session_scratchlist (
                session_id TEXT NOT NULL,
                entry_id TEXT NOT NULL,
                text TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (session_id, entry_id),
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_session_scratchlist_session_created
                ON session_scratchlist(session_id, created_at DESC);
        `)
    }

    private migrateFromV12ToV13(): void {
        // Two development branches previously used schema v12 for different
        // tables. Reconcile both shapes before advancing the version.
        this.migrateFromV11ToV12()
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS message_epochs (
                session_id TEXT PRIMARY KEY,
                epoch INTEGER NOT NULL DEFAULT 0,
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            )
        `)
    }

    private migrateFromV13ToV14(): void {
        // Repair v13 databases produced before the divergent v12 migrations
        // were reconciled. Both underlying migrations are idempotent.
        this.migrateFromV12ToV13()
    }

    /**
     * tiann/hapi#921 (scratchlist v2.2): attachment metadata JSON column.
     * Bytes live on hub filesystem under HAPI_HOME/scratchlist-attachments/.
     * Upstream ladder: V11→V12 = session_scratchlist (#896); V12–V14 =
     * message_epochs reconciliation; this step is V14→V15 for attachments.
     *
     * Rollback: `ALTER TABLE session_scratchlist DROP COLUMN attachments` is
     * unsupported on older SQLite; rebuild DB or leave column unused.
     */
    private migrateFromV14ToV15(): void {
        const columns = this.db.prepare('PRAGMA table_info(session_scratchlist)').all() as Array<{ name: string }>
        if (!columns.some((col) => col.name === 'attachments')) {
            this.db.exec(`ALTER TABLE session_scratchlist ADD COLUMN attachments TEXT DEFAULT NULL`)
        }
    }

    /**
     * V16 has no DDL change: messages.content may now hold zstd-compressed
     * BLOBs alongside legacy plaintext JSON TEXT (see contentCodec.ts). The
     * version bump exists so an older hub build refuses to open the DB with a
     * schema-mismatch error instead of silently rendering every compressed
     * message as null.
     */
    private migrateFromV15ToV16(): void {}

    private migrateFromV16ToV17(): void {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS usage_events (
                session_id TEXT NOT NULL,
                source_key TEXT NOT NULL,
                source_seq INTEGER NOT NULL,
                created_at INTEGER NOT NULL,
                agent TEXT NOT NULL,
                model TEXT,
                kind TEXT NOT NULL CHECK (kind IN ('delta', 'cumulative')),
                input_tokens INTEGER NOT NULL DEFAULT 0,
                output_tokens INTEGER NOT NULL DEFAULT 0,
                cache_read_tokens INTEGER NOT NULL DEFAULT 0,
                cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (session_id, source_key),
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_usage_events_session_created
                ON usage_events(session_id, created_at, source_seq);
            CREATE INDEX IF NOT EXISTS idx_usage_events_created
                ON usage_events(created_at);
        `)
    }

    private migrateFromV17ToV18(): void {
        // Usage events are a rebuildable index; v18 changes their source key
        // and baseline semantics, so stale rows must not be mixed with new ones.
        const columns = new Set(
            (this.db.prepare('PRAGMA table_info(usage_events)').all() as Array<{ name: string }>)
                .map((column) => column.name)
        )
        for (const name of [
            'last_input_tokens',
            'last_output_tokens',
            'last_cache_read_tokens',
            'last_cache_creation_tokens'
        ]) {
            if (!columns.has(name)) {
                this.db.exec(`ALTER TABLE usage_events ADD COLUMN ${name} INTEGER`)
            }
        }
        this.db.exec('DELETE FROM usage_events')
    }

    private migrateFromV18ToV19(): void {
        // Cumulative event keys are stable in v19, so repeated transcript
        // imports collapse to one snapshot. Rebuild the derived index once.
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS usage_scan_state (
                session_id TEXT PRIMARY KEY,
                message_epoch INTEGER NOT NULL DEFAULT 0,
                last_seq INTEGER NOT NULL DEFAULT 0,
                parser_version INTEGER NOT NULL DEFAULT 2,
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            );
            DELETE FROM usage_events;
            DELETE FROM usage_scan_state;
        `)
    }

    private migrateFromV19ToV20(): void {
        // tiann/hapi#1359 stamps a stable session-model fallback onto usage
        // events that predate model attribution. That only helps events
        // indexed after the upgrade, so clear the scan state once to force
        // usageService's lazy re-index to re-derive every event. The events
        // table is left alone: the re-index replaces each session's rows and
        // reuses any previously indexed explicit models.
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS usage_scan_state (
                session_id TEXT PRIMARY KEY,
                message_epoch INTEGER NOT NULL DEFAULT 0,
                last_seq INTEGER NOT NULL DEFAULT 0,
                parser_version INTEGER NOT NULL DEFAULT 2,
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            );
            DELETE FROM usage_scan_state;
        `)
    }

    private migrateFromV20ToV21(): void {
        // Usage events and scan cursors are a derived index. v21 moves cache
        // normalization to parse time, so every row must be rebuilt under the
        // same inclusive-input invariant rather than mixing old and new rows.
        this.db.exec(`
            DELETE FROM usage_events;
            DELETE FROM usage_scan_state;
        `)
    }

    private migrateFromV21ToV22(): void {
        // Upstream #1115 dual-pin columns.
        const columns = this.getSessionColumnNames()
        if (columns.size === 0) return
        if (!columns.has('pinned')) {
            this.db.exec('ALTER TABLE sessions ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0')
        }
        if (!columns.has('global_pinned')) {
            this.db.exec('ALTER TABLE sessions ADD COLUMN global_pinned INTEGER NOT NULL DEFAULT 0')
        }
    }

    /** v23→v24: add the iOS push envelope key. */
    private migrateFromV23ToV24(): void {
        const fcmColumns = this.db.prepare('PRAGMA table_info(fcm_devices)').all() as Array<{ name: string }>
        if (fcmColumns.length > 0 && !fcmColumns.some((column) => column.name === 'push_key')) {
            this.db.exec('ALTER TABLE fcm_devices ADD COLUMN push_key TEXT')
        }
    }

    /** v24→v25: add durable unknown-delivery state for steers. */
    private migrateFromV24ToV25(): void {
        const messageColumns = this.getMessageColumnNames()
        if (messageColumns.size > 0 && !messageColumns.has('delivery_state')) {
            this.db.exec("ALTER TABLE messages ADD COLUMN delivery_state TEXT NOT NULL DEFAULT 'queued'")
        }
    }

    /** v25→v26: make empty immediate-queue heartbeat replay an indexed lookup. */
    private migrateFromV25ToV26(): void {
        this.db.exec(`
            CREATE INDEX IF NOT EXISTS idx_messages_immediate_queued
                ON messages(session_id, seq)
                WHERE invoked_at IS NULL
                  AND local_id IS NOT NULL
                  AND scheduled_at IS NULL
                  AND delivery_state = 'queued';
        `)
    }

    /**
     * A2A Layer 1 / P1 (#1374) + P3 substrate: hub work-graph ledger tables.
     * Namespace + principal_json required on every events row.
     * Bumped as v22→v23 because upstream main already ships schema 22.
     */
    private migrateFromV22ToV23(): void {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS events (
                id TEXT PRIMARY KEY,
                ts INTEGER NOT NULL,
                source_kind TEXT NOT NULL,
                source_ref TEXT NOT NULL,
                sink_kind TEXT,
                sink_ref TEXT,
                event_type TEXT NOT NULL,
                summary TEXT,
                payload_json TEXT,
                artifact_refs TEXT NOT NULL DEFAULT '[]',
                tags TEXT NOT NULL DEFAULT '[]',
                related_session_id TEXT,
                related_event_id TEXT,
                provenance TEXT,
                idempotency_key TEXT,
                dedupe_key TEXT,
                confidence REAL,
                severity TEXT,
                expires_at INTEGER,
                namespace TEXT NOT NULL,
                principal_json TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_events_namespace_ts
                ON events(namespace, ts DESC);
            CREATE INDEX IF NOT EXISTS idx_events_namespace_related_session
                ON events(namespace, related_session_id, ts DESC);
            CREATE INDEX IF NOT EXISTS idx_events_namespace_expires
                ON events(namespace, expires_at);
            CREATE UNIQUE INDEX IF NOT EXISTS idx_events_namespace_idempotency
                ON events(namespace, idempotency_key)
                WHERE idempotency_key IS NOT NULL;

            CREATE TABLE IF NOT EXISTS event_links (
                id TEXT PRIMARY KEY,
                from_event_id TEXT NOT NULL,
                to_event_id TEXT NOT NULL,
                relation_type TEXT NOT NULL,
                created_at INTEGER NOT NULL,
                metadata_json TEXT,
                namespace TEXT NOT NULL,
                FOREIGN KEY (from_event_id) REFERENCES events(id) ON DELETE CASCADE,
                FOREIGN KEY (to_event_id) REFERENCES events(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_event_links_namespace_from
                ON event_links(namespace, from_event_id);
            CREATE INDEX IF NOT EXISTS idx_event_links_namespace_to
                ON event_links(namespace, to_event_id);
        `)
    }

    /**
     * v26→v27: keep the session-list future-scheduled lookup indexed and
     * initialize the derived message-content search tables.
     */
    private migrateFromV26ToV27(): void {
        this.db.exec(`
            CREATE INDEX IF NOT EXISTS idx_messages_future_scheduled_queued
                ON messages(session_id, scheduled_at)
                WHERE invoked_at IS NULL
                  AND local_id IS NOT NULL
                  AND scheduled_at IS NOT NULL
                  AND delivery_state = 'queued';
        `)
        createMessageContentSearchTable(this.db)
        if (this.getMessageColumnNames().size === 0) return
        this.rebuildMessageContentSearchIndex()
    }

    private migrateFromV26ToV30(): void {
        this.migrateFromV26ToV27()
        this.migrateFromV27ToV28()
        this.migrateFromV28ToV29()
    }

    /** Complete the derived message-content index lookup added after v27. */
    private migrateFromV27ToV28(): void {
        createMessageContentSearchTable(this.db)
        backfillMessageContentSearchLookup(this.db)
        if (this.getSessionColumnNames().size === 0) return
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS session_turns (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                session_id TEXT NOT NULL,
                namespace TEXT NOT NULL,
                started_at INTEGER NOT NULL,
                ended_at INTEGER,
                end_reason TEXT,
                started_by TEXT NOT NULL,
                recover_until INTEGER,
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_session_turns_namespace_started
                ON session_turns(namespace, started_at);
            CREATE INDEX IF NOT EXISTS idx_session_turns_session_started
                ON session_turns(session_id, started_at);
            CREATE UNIQUE INDEX IF NOT EXISTS idx_session_turns_one_open
                ON session_turns(session_id)
                WHERE ended_at IS NULL;
        `)
    }

    /** Add the indexed short-query n-gram table to the message-content index. */
    private migrateFromV28ToV29(): void {
        createMessageContentSearchTable(this.db)
        backfillMessageContentSearchShortIndex(this.db)
        const columns = this.getSessionColumnNames()
        if (columns.size === 0 || columns.has('last_user_message_at')) return
        this.db.transaction(() => {
            this.db.exec('ALTER TABLE sessions ADD COLUMN last_user_message_at INTEGER')
            if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages'").get()) {
                backfillLastUserMessageAt(this.db)
            }
        })()
    }

    /** v29→v30: add read-state revisions. */
    private migrateFromV29ToV30(): void {
        const columns = this.getSessionColumnNames()
        for (const name of ['content_revision', 'read_revision', 'read_state_version', 'manual_unread']) {
            if (columns.size > 0 && !columns.has(name)) {
                this.db.exec(`ALTER TABLE sessions ADD COLUMN ${name} INTEGER NOT NULL DEFAULT 0`)
            }
        }

        const messageColumns = this.getMessageColumnNames()
        if (messageColumns.size > 0 && !messageColumns.has('content_revision')) {
            this.db.exec('ALTER TABLE messages ADD COLUMN content_revision INTEGER NOT NULL DEFAULT 0')
        }
    }

    /** v30→v31: create and backfill the message-content search index. */
    private migrateFromV30ToV31(): void {
        createMessageContentSearchTable(this.db)
        if (this.getMessageColumnNames().size > 0) this.rebuildMessageContentSearchIndex()
    }

    private rebuildMessageContentSearchIndex(): void {
        console.log('[Store] Rebuilding message search index...')
        rebuildMessageContentSearch(this.db)
    }

    /** Blocked-agent session-list chrome (#1717): persist the last
     *  AGENT_NOTIFY_SUMMARY footer so the list can flag stuck agents without
     *  re-reading messages. Appended after upstream's real v37→v38/v38→v39
     *  (push-prefs, session receipts) rather than displacing them — see
     *  SCHEMA_VERSION migration-ladder comment above. */
    private migrateFromV39ToV40(): void {
        const columns = this.getSessionColumnNames()
        if (columns.size === 0) return
        if (!columns.has('last_notify_status')) {
            this.db.exec('ALTER TABLE sessions ADD COLUMN last_notify_status TEXT')
        }
        if (!columns.has('last_notify_at')) {
            this.db.exec('ALTER TABLE sessions ADD COLUMN last_notify_at INTEGER')
        }
        if (!columns.has('last_notify_note')) {
            this.db.exec('ALTER TABLE sessions ADD COLUMN last_notify_note TEXT')
        }
    }

    /** Operator manual-unblock watermark + rationale (#1717). */
    private migrateFromV40ToV41(): void {
        const columns = this.getSessionColumnNames()
        if (columns.size === 0) return
        if (!columns.has('blocked_ack_at')) {
            this.db.exec('ALTER TABLE sessions ADD COLUMN blocked_ack_at INTEGER')
        }
        if (!columns.has('blocked_ack_reason')) {
            this.db.exec('ALTER TABLE sessions ADD COLUMN blocked_ack_reason TEXT')
        }
    }

    /** Persisted clear boundary (#1717): an incoming footer older than the
     *  turn that cleared the last one has already been answered. Survives the
     *  turn ending and a restart, which `activeTurnStartedAt` does not. */
    private migrateFromV41ToV42(): void {
        const columns = this.getSessionColumnNames()
        if (columns.size === 0) return
        if (!columns.has('last_notify_cleared_at')) {
            this.db.exec('ALTER TABLE sessions ADD COLUMN last_notify_cleared_at INTEGER')
        }
        if (!columns.has('last_notify_updated_at')) {
            this.db.exec('ALTER TABLE sessions ADD COLUMN last_notify_updated_at INTEGER')
        }
        // The author time of the footer a delivery superseded, in the RUNNER's
        // clock. Delivery nulls `last_notify_at`, so without this a footer from
        // the already-answered turn arriving late for the first time has
        // nothing to be measured against and walks back in. Two footers from
        // one runner are a sound comparison; this is that, kept across the
        // clear.
        // The footer's HUB arrival, kept beside its runner-clock author time.
        // Each guard then compares inside one clock domain.
        if (!columns.has('last_notify_received_at')) {
            this.db.exec('ALTER TABLE sessions ADD COLUMN last_notify_received_at INTEGER')
        }
        if (!columns.has('last_notify_cleared_author_at')) {
            this.db.exec('ALTER TABLE sessions ADD COLUMN last_notify_cleared_author_at INTEGER')
        }
        if (!columns.has('blocked_ack_key')) {
            this.db.exec('ALTER TABLE sessions ADD COLUMN blocked_ack_key TEXT')
        }
        // The session-end sweep stamps `invoked_at` on immediate queued rows
        // the runtime never received, so `invoked_at` alone cannot answer "did
        // the agent see this reply?". A dedicated marker keeps that distinction
        // out of `delivery_state`, whose values drive dispatch and replay.
        const messageColumns = this.getMessageColumnNames()
        if (messageColumns.size > 0 && !messageColumns.has('swept_at')) {
            this.db.exec('ALTER TABLE messages ADD COLUMN swept_at INTEGER')
        }
        // When the HUB received this message, as opposed to `created_at`, which
        // is the agent runner's own clock preserved through transcript replay.
        // This is what makes "did the operator's reply reach the agent after
        // this footer arrived?" answerable: `invoked_at` is a hub stamp, so it
        // belongs beside another hub stamp. Insertion `seq` cannot serve —
        // allocation is MAX(seq)+1, so cancelling a queued row frees its number
        // for reuse — and merge renumbering makes cross-session positions
        // synthetic rather than real. A timestamp is durable under both.
        if (messageColumns.size > 0 && !messageColumns.has('received_at')) {
            this.db.exec('ALTER TABLE messages ADD COLUMN received_at INTEGER')
        }
        // Whether the delivery actually reached the agent. A locally handled
        // slash command, a rejected or aborted prompt and a failed steer all
        // get `invoked_at` stamped while the agent never saw them, so
        // `invoked_at` alone wrongly reads as "the operator answered this".
        // NULL means "written before this column existed" and keeps the old
        // permissive reading, so an upgrade does not un-answer historical work.
        if (messageColumns.size > 0 && !messageColumns.has('agent_delivered')) {
            this.db.exec('ALTER TABLE messages ADD COLUMN agent_delivered INTEGER')
        }
    }

    /** Whether a prompt joined a running turn, for receipts to tell whose turn a reply belongs to. NULL: consumed before this. */
    private migrateFromV42ToV43(): void {
        const columns = this.getMessageColumnNames()
        if (columns.size > 0 && !columns.has('joined_turn')) {
            this.db.exec('ALTER TABLE messages ADD COLUMN joined_turn INTEGER')
        }
    }

    private getSessionColumnNames(): Set<string> {
        const rows = this.db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>
        return new Set(rows.map((row) => row.name))
    }

    private getMachineColumnNames(): Set<string> {
        const rows = this.db.prepare('PRAGMA table_info(machines)').all() as Array<{ name: string }>
        return new Set(rows.map((row) => row.name))
    }

    private getMessageColumnNames(): Set<string> {
        const rows = this.db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>
        return new Set(rows.map((row) => row.name))
    }

    /**
     * v31→v32: #1404 session-attached jobs (after upstream took v30→v31 for FTS).
     * Also repairs session_turns + last_user_message_at for fork DBs that
     * previously burned those version numbers on an earlier jobs remap —
     * both ensures are idempotent.
     */
    private migrateFromV31ToV32(): void {
        this.migrateFromV27ToV28()
        this.migrateFromV28ToV29()
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS session_jobs (
                session_id TEXT NOT NULL,
                job_key TEXT NOT NULL,
                label TEXT NOT NULL,
                status TEXT NOT NULL,
                done REAL,
                total REAL,
                remaining REAL,
                unit TEXT,
                detail TEXT,
                wake_on_terminal INTEGER NOT NULL DEFAULT 0,
                wake_prompt TEXT,
                wake_emitted_run_id TEXT,
                heartbeat_at INTEGER NOT NULL,
                started_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                PRIMARY KEY (session_id, job_key),
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            );
            CREATE INDEX IF NOT EXISTS idx_session_jobs_session_status_updated
                ON session_jobs(session_id, status, updated_at DESC);
        `)
    }

    /**
     * v32→v33: supervisor run generation — CAS fence for key reuse (#1424).
     * Also ensures message-content FTS for fork DBs that already sat at tip 32
     * (jobs+run_id) before this merge absorbed upstream v30→v31 search.
     * Also ensures upstream read-state columns for older fork tips.
     */
    private migrateFromV32ToV33(): void {
        this.migrateFromV29ToV30()
        this.migrateFromV30ToV31()
        const cols = this.db.prepare('PRAGMA table_info(session_jobs)').all() as Array<{ name: string }>
        if (cols.length > 0 && !cols.some((c) => c.name === 'run_id')) {
            this.db.exec('ALTER TABLE session_jobs ADD COLUMN run_id TEXT')
        }
    }

    /**
     * v33→v34: tiann/hapi#1489 — opt-in terminal wake + one-shot claim marker.
     */
    private migrateFromV33ToV34(): void {
        const cols = this.db.prepare('PRAGMA table_info(session_jobs)').all() as Array<{ name: string }>
        const names = new Set(cols.map((c) => c.name))
        if (!names.has('wake_on_terminal')) {
            this.db.exec('ALTER TABLE session_jobs ADD COLUMN wake_on_terminal INTEGER NOT NULL DEFAULT 0')
        }
        if (!names.has('wake_prompt')) {
            this.db.exec('ALTER TABLE session_jobs ADD COLUMN wake_prompt TEXT')
        }
        if (!names.has('wake_emitted_run_id')) {
            this.db.exec('ALTER TABLE session_jobs ADD COLUMN wake_emitted_run_id TEXT')
        }
    }

    /**
     * v34→v35: durable redirects from merged-away session ids to the surviving
     * row, so links and peer references to a merged session keep resolving.
     */
    private migrateFromV34ToV35(): void {
        this.db.exec(`
            CREATE TABLE IF NOT EXISTS session_redirects (
                old_id TEXT PRIMARY KEY,
                new_id TEXT NOT NULL,
                namespace TEXT NOT NULL,
                created_at INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_session_redirects_namespace_new
                ON session_redirects(namespace, new_id);
        `)
    }

    /** v35→v36: WebAuthn credentials that can be exchanged for a web JWT. */
    private migrateFromV35ToV36(): void {
        this.db.exec(PASSKEY_CREDENTIALS_TABLE_SQL)
    }

    /**
     * v36→v37: assign stable run_id values to pre-fence NULL rows so list /
     * delete-conflict / clear-stale all observe the same generation.
     */
    private migrateFromV36ToV37(): void {
        const cols = this.db.prepare('PRAGMA table_info(session_jobs)').all() as Array<{ name: string }>
        if (cols.length === 0 || !cols.some((c) => c.name === 'run_id')) return
        const rows = this.db.prepare(
            `SELECT session_id, job_key FROM session_jobs WHERE run_id IS NULL`
        ).all() as Array<{ session_id: string; job_key: string }>
        const update = this.db.prepare(
            `UPDATE session_jobs SET run_id = ?
             WHERE session_id = ? AND job_key = ? AND run_id IS NULL`
        )
        for (const row of rows) {
            update.run(randomUUID(), row.session_id, row.job_key)
        }
    }

    /**
     * v37→v38: per-device push event filter JSON on `fcm_devices`. Upstream's
     * own real slot — unchanged from main, kept first so a database already
     * at v37 via plain upstream main runs it the same way here.
     */
    private migrateFromV37ToV38(): void {
        const cols = this.db.prepare('PRAGMA table_info(fcm_devices)').all() as Array<{ name: string }>
        if (cols.length === 0) return
        if (!cols.some((c) => c.name === 'preferences_json')) {
            this.db.exec('ALTER TABLE fcm_devices ADD COLUMN preferences_json TEXT')
        }
    }

    /**
     * v38→v39: session receipts (the hub's promise to post a worker's reply
     * back into the session that messaged it). Idempotent. Upstream's own
     * real slot — unchanged from main, same reasoning as v37→v38 above.
     * Rollback: `DROP TABLE session_receipts; PRAGMA user_version = 38;`
     */
    private migrateFromV38ToV39(): void {
        this.db.exec(SESSION_RECEIPTS_TABLE_SQL)
    }

    private ensureUsageScanParserVersion(): void {
        const columns = this.db.prepare('PRAGMA table_info(usage_scan_state)').all() as Array<{ name: string }>
        if (columns.length === 0) return
        if (!columns.some((col) => col.name === 'parser_version')) {
            this.db.exec('ALTER TABLE usage_scan_state ADD COLUMN parser_version INTEGER NOT NULL DEFAULT 2')
            this.db.exec('DELETE FROM usage_scan_state')
        }
    }

    /**
     * Unversioned so databases already at the current schema version pick it
     * up without consuming a schema version that upstream may claim.
     */
    private ensureUninvokedLocalMessageIndex(): void {
        if (this.getMessageColumnNames().size === 0) return
        this.db.exec(`
            CREATE INDEX IF NOT EXISTS idx_messages_uninvoked_local
                ON messages(session_id, seq)
                WHERE invoked_at IS NULL AND local_id IS NOT NULL
        `)
    }

    private getUserVersion(): number {
        const row = this.db.prepare('PRAGMA user_version').get() as { user_version: number } | undefined
        return row?.user_version ?? 0
    }

    private setUserVersion(version: number): void {
        this.db.exec(`PRAGMA user_version = ${version}`)
    }

    private hasAnyUserTables(): boolean {
        const row = this.db.prepare(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1"
        ).get() as { name?: string } | undefined
        return Boolean(row?.name)
    }

    private assertRequiredTablesPresent(): void {
        const placeholders = REQUIRED_TABLES.map(() => '?').join(', ')
        const rows = this.db.prepare(
            `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN (${placeholders})`
        ).all(...REQUIRED_TABLES) as Array<{ name: string }>
        const existing = new Set(rows.map((row) => row.name))
        const missing = REQUIRED_TABLES.filter((table) => !existing.has(table))

        if (missing.length > 0) {
            throw new Error(
                `SQLite schema is missing required tables (${missing.join(', ')}). ` +
                'Back up and rebuild the database, or run an offline migration to the expected schema version.'
            )
        }
    }

    private buildSchemaMismatchError(currentVersion: number): Error {
        const location = (this._dbPath === ':memory:' || this._dbPath.startsWith('file::memory:'))
            ? 'in-memory database'
            : this._dbPath
        return new Error(
            `SQLite schema version mismatch for ${location}. ` +
            `Expected ${SCHEMA_VERSION}, found ${currentVersion}. ` +
            'This build does not run compatibility migrations. ' +
            'Back up and rebuild the database, or run an offline migration to the expected schema version.'
        )
    }
}
