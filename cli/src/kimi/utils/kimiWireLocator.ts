import { createHash } from 'node:crypto';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { join, resolve } from 'node:path';
import { logger } from '@/ui/logger';
import { getKimiCodeHome } from './config';
import { hashKimiWirePrefix, type KimiWireBaseline } from './kimiWireFingerprint';
import { readKimiSessionLock, type KimiSessionLock } from './kimiSessionLock';
import { createChildSubtreeMatcher, type ChildSubtreeMatcher } from './kimiChildProcessTree';

export type LocatedKimiWire = {
    sessionId: string;
    wirePath: string;
    statePath: string;
    // File identity and byte offset of the wire file when this launch began;
    // events after it belong to this launch even when they confirmed the resume.
    wireBaseline?: KimiWireBaseline;
};

export type KimiWireLocator = {
    /** Captures pre-existing session dirs or the resumed wire baseline right
     * before spawning the TUI. No-op after leaving idle. */
    prepare: () => Promise<void>;
    /** Transitions snapshotted -> active from child.once('spawn') and starts
     * interval polling without an immediate t=0 scan. The spawned child's pid
     * gates the fresh-journal ownership checks. */
    activate: (childPid?: number) => void;
    /** Stops polling and awaits in-flight work without starting a new scan. */
    cleanup: () => Promise<void>;
};

type KimiWireLocatorOptions = {
    cwd: string;
    startupTimestampMs?: number;
    resumeSessionId?: string | null;
    intervalMs?: number;
    onLocated: (located: LocatedKimiWire) => void;
    onAmbiguous?: (sessionIds: string[]) => void;
};

const DEFAULT_LOCATOR_INTERVAL_MS = 500;
// Grace for same-machine timestamp skew between hapi recording its launch
// time and kimi-code creating the session directory or stamping its session
// lock right after.
const STARTUP_GRACE_MS = 2000;

/** Bytes searched from the measured end for the last record terminator. */
const RECORD_BOUNDARY_TAIL_BYTES = 64 * 1024;

const WORKDIR_KEY_PREFIX = 'wd_';
const WORKDIR_HASH_LENGTH = 12;
const MAX_WORKDIR_SLUG_LENGTH = 40;

function slugifyWorkDirName(name: string): string {
    const slug = name
        .toLowerCase()
        .replaceAll(/[^a-z0-9._-]+/g, '-')
        .replaceAll(/^-+|-+$/g, '')
        .slice(0, MAX_WORKDIR_SLUG_LENGTH)
        .replaceAll(/^-+|-+$/g, '');
    return slug === '' || slug === '.' || slug === '..' ? 'workspace' : slug;
}

/**
 * Mirrors kimi-code's workspace identity (`packages/agent-core-v2/src/_base/utils/workdir-slug.ts`):
 * `wd_<slug>_<sha256(normalizedWorkDir).slice(0,12)>`. Sessions for a working
 * directory live under `<KIMI_CODE_HOME>/sessions/<workspaceId>/session_<id>/`.
 */
export function encodeKimiWorkDirKey(workDir: string): string {
    const normalized = workDir.replace(/\\/g, '/').replace(/\/+$/, '');
    const base = normalized.split('/').pop() ?? normalized;
    const slug = slugifyWorkDirName(base);
    const hash = createHash('sha256').update(normalized).digest('hex').slice(0, WORKDIR_HASH_LENGTH);
    return `${WORKDIR_KEY_PREFIX}${slug}_${hash}`;
}

export function getKimiWorkspaceDir(workDir: string): string {
    return join(getKimiCodeHome(), 'sessions', encodeKimiWorkDirKey(workDir));
}

export function getKimiWirePath(sessionDir: string): string {
    return join(sessionDir, 'agents', 'main', 'wire.jsonl');
}

export function getKimiStatePath(sessionDir: string): string {
    return join(sessionDir, 'state.json');
}

/**
 * Polls the kimi-code session storage for the session the locally spawned
 * `kimi` process just created in this working directory, and resolves with
 * its wire transcript and state paths. A journal is bound only when
 * kimi-code's session lock for it names a process inside the launched
 * child's subtree and was stamped after hapi's launch — for fresh sessions
 * and explicit resumes alike; a resume additionally confirms the journal
 * changed after the launch.
 */
export function createKimiWireLocator(options: KimiWireLocatorOptions): KimiWireLocator {
    const locator = new KimiWireLocatorImpl(options);
    return {
        prepare: () => locator.prepare(),
        activate: (childPid?: number) => locator.activate(childPid),
        cleanup: () => locator.cleanup()
    };
}

type LocatorState = 'idle' | 'snapshotted' | 'active' | 'settled' | 'stopped';

class KimiWireLocatorImpl {
    private readonly workspaceDir: string;
    private readonly targetCwd: string;
    private readonly configuredStartupTimestampMs: number | undefined;
    private startupTimestampMs: number;
    private readonly resumeSessionId: string | null;
    private childPid: number | null = null;
    private readonly intervalMs: number;
    private readonly onLocated: KimiWireLocatorOptions['onLocated'];
    private readonly onAmbiguous?: KimiWireLocatorOptions['onAmbiguous'];
    private readonly initialSessionIds = new Set<string>();
    // Journal boundary recorded when this launch's lock was first confirmed,
    // and the file identity it belongs to. Later polls reuse it.
    private lockBoundary: { device: number; inode: number; size: number } | null = null;
    private resumeWireBaseline: { size: number; mtimeMs: number; device: number; inode: number; prefixHash: string | null; content: Buffer | null } | null = null;
    // File identity a confirmed identical comparison belongs to; polls skip
    // rehashing while the candidate still matches it.
    private identicalReplacement: {
        device: number;
        inode: number;
        size: number;
        mtimeMs: number;
        ctimeMs: number;
    } | null = null;
    private interval: ReturnType<typeof setInterval> | null = null;
    private preparePromise: Promise<void> | null = null;
    private scanPromise: Promise<void> | null = null;
    private state: LocatorState = 'idle';

    constructor(options: KimiWireLocatorOptions) {
        this.workspaceDir = getKimiWorkspaceDir(options.cwd);
        this.targetCwd = normalizePath(options.cwd);
        this.configuredStartupTimestampMs = options.startupTimestampMs;
        this.startupTimestampMs = options.startupTimestampMs ?? 0;
        this.resumeSessionId = options.resumeSessionId ?? null;
        this.intervalMs = options.intervalMs ?? DEFAULT_LOCATOR_INTERVAL_MS;
        this.onLocated = options.onLocated;
        this.onAmbiguous = options.onAmbiguous;
    }

    async prepare(): Promise<void> {
        if (this.state !== 'idle') {
            return;
        }
        if (this.preparePromise) {
            return this.preparePromise;
        }
        const task = this.captureBaseline().catch((error) => {
            logger.debug('[kimi-wire-locator] Failed to prepare baseline', error);
        });
        this.preparePromise = task;
        try {
            await task;
        } finally {
            this.preparePromise = null;
        }
    }

    private async captureBaseline(): Promise<void> {
        this.startupTimestampMs = this.configuredStartupTimestampMs ?? Date.now();
        if (this.resumeSessionId) {
            // A resumed session already has a wire file. Record its current
            // state so a pre-existing file alone cannot confirm that this
            // launch opened the conversation. The prefix fingerprint tells a
            // replacement journal apart from a copy of this one.
            let sessionDirName: string | null = null;
            try {
                const entries = await readdir(this.workspaceDir, { withFileTypes: true });
                const match = entries.find((entry) =>
                    entry.isDirectory()
                    && entry.name.startsWith('session_')
                    && entry.name === this.resumeSessionId
                );
                sessionDirName = match?.name ?? null;
            } catch {
                sessionDirName = null;
            }
            if (sessionDirName) {
                const resumeWirePath = getKimiWirePath(join(this.workspaceDir, sessionDirName));
                const stats = await stat(resumeWirePath).catch(() => null);
                if (stats?.isFile()) {
                    const prefixHash = await hashKimiWirePrefix(resumeWirePath, stats.size);
                    const content = prefixHash === null ? null : await readFile(resumeWirePath).catch(() => null);
                    this.resumeWireBaseline = {
                        size: stats.size,
                        mtimeMs: stats.mtimeMs,
                        device: stats.dev,
                        inode: stats.ino,
                        prefixHash,
                        content
                    };
                }
            }
        } else {
            // Snapshot pre-existing sessions: only directories that appear
            // AFTER prepare() may belong to the process hapi is about to spawn.
            // Without this, an immediate retry could bind to the previous
            // launch's session (created inside the birth-time grace window).
            try {
                const entries = await readdir(this.workspaceDir, { withFileTypes: true });
                for (const entry of entries) {
                    if (entry.isDirectory() && entry.name.startsWith('session_')) {
                        this.initialSessionIds.add(entry.name);
                    }
                }
            } catch {
                // Workspace dir does not exist yet — nothing to exclude.
            }
        }
        if (this.state === 'idle') {
            this.state = 'snapshotted';
        }
    }

    activate(childPid?: number): void {
        if (this.state !== 'snapshotted') {
            return;
        }
        this.childPid = childPid ?? null;
        this.state = 'active';
        // No immediate t=0 scan: a freshly spawned process has not written a
        // journal yet, and discovery polls only while the child stays alive.
        this.interval = setInterval(() => void this.scan(), this.intervalMs);
        this.interval.unref?.();
    }

    async cleanup(): Promise<void> {
        this.clearTimer();
        this.state = 'stopped';
        const pendingPrepare = this.preparePromise;
        if (pendingPrepare) {
            await pendingPrepare.catch(() => {});
        }
        const pendingScan = this.scanPromise;
        if (pendingScan) {
            await pendingScan.catch(() => {});
        }
    }

    private clearTimer(): void {
        if (this.interval) {
            clearInterval(this.interval);
            this.interval = null;
        }
    }

    private settle(): void {
        this.state = 'settled';
        this.clearTimer();
    }

    private async scan(): Promise<void> {
        if (this.state !== 'active' || this.scanPromise) {
            return this.scanPromise ?? Promise.resolve();
        }
        this.scanPromise = this.runScan();
        try {
            await this.scanPromise;
        } finally {
            this.scanPromise = null;
        }
    }

    private async runScan(): Promise<void> {
        if (this.state !== 'active') {
            return;
        }
        if (this.childPid === null) {
            // Without the launched child's pid this launch cannot prove which
            // journal is its own; discovery stays unset for the launch, for
            // fresh sessions and explicit resumes alike.
            return;
        }

        // A journal belongs to this launch only when kimi-code's session lock
        // for it names a process inside the launched child's subtree and was
        // stamped after hapi's launch. The lock is checked while listing
        // candidates, before any journal contents are read: without a lock
        // naming this launch (another holder, no lock on an older or
        // lock-disabled kimi-code, or the lock not yet re-claimed after the
        // session went idle) there is no proof the records are ours, so the
        // journal stays unbound (fail closed).
        const subtree = createChildSubtreeMatcher(this.childPid);
        const owned = await this.listCandidates(subtree);
        if (this.state !== 'active' || owned.length === 0) {
            return;
        }
        if (owned.length > 1) {
            logger.warn(
                `[kimi-wire-locator] Ambiguous kimi sessions (${owned.length} journals locked by this launch); refusing attachment`,
                owned.map((candidate) => candidate.sessionId)
            );
            this.settle();
            this.onAmbiguous?.(owned.map((candidate) => candidate.sessionId));
            return;
        }
        const [located] = owned;
        logger.debug(`[kimi-wire-locator] Located ${located.sessionId} at ${located.wirePath}`);
        this.settle();
        this.onLocated(located);
    }

    private async lockMatchesLaunch(sessionId: string, subtree: ChildSubtreeMatcher): Promise<boolean> {
        const lock: KimiSessionLock | null = await readKimiSessionLock(sessionId);
        if (lock === null) {
            return false;
        }
        // kimi-code stamps the lock when it takes it, which happens after hapi
        // recorded the launch; the grace absorbs same-machine clock skew. A
        // stamp older than the launch marks a lock left behind by an earlier
        // process (possibly with this child's pid recycled).
        if (lock.startedAt < this.startupTimestampMs - STARTUP_GRACE_MS) {
            return false;
        }
        return subtree.matches(lock.pid);
    }

    private async listCandidates(subtree: ChildSubtreeMatcher): Promise<LocatedKimiWire[]> {
        let entries;
        try {
            entries = await readdir(this.workspaceDir, { withFileTypes: true });
        } catch {
            return [];
        }

        const candidates: LocatedKimiWire[] = [];
        for (const entry of entries) {
            if (!entry.isDirectory() || !entry.name.startsWith('session_')) {
                continue;
            }
            if (this.resumeSessionId && entry.name !== this.resumeSessionId) {
                continue;
            }

            const sessionDir = join(this.workspaceDir, entry.name);
            const wirePath = getKimiWirePath(sessionDir);
            const statePath = getKimiStatePath(sessionDir);
            let wireStats: Stats | null = null;
            let wireStatFailure: unknown = null;
            try {
                wireStats = await stat(wirePath);
            } catch (error) {
                wireStatFailure = error;
            }
            if (wireStatFailure !== null || wireStats === null || !wireStats.isFile()) {
                // The journal this poll would measure cannot be stat'd; the poll
                // is skipped and retried, logged so it is not silent.
                if (this.resumeSessionId) {
                    logger.debug(
                        `[kimi-wire-locator] Could not measure resumed kimi journal at ${wirePath}; skipping this poll`,
                        wireStatFailure ?? 'not a regular file'
                    );
                }
                continue;
            }

            if (!this.resumeSessionId) {
                if (this.initialSessionIds.has(entry.name)) {
                    continue;
                }
                const dirStats = await stat(sessionDir).catch(() => null);
                const createdMs = dirStats?.birthtimeMs && dirStats.birthtimeMs > 0
                    ? dirStats.birthtimeMs
                    : dirStats?.mtimeMs ?? 0;
                if (createdMs < this.startupTimestampMs - STARTUP_GRACE_MS) {
                    continue;
                }
                if (!(await this.matchesWorkDir(sessionDir))) {
                    continue;
                }
            }

            // The lock names the process that owns the session, so it is
            // checked before reading the journal: a journal held by another
            // process cannot bind, and rereading it on every poll would cost a
            // full read for the rest of the launch.
            if (!(await this.lockMatchesLaunch(entry.name, subtree))) {
                continue;
            }

            // A resume publishes only with its lock boundary: without it the
            // scanner cannot tell records written before the lock from records
            // written after. The next poll retries the measurement.
            let resumeLockedStats: Stats | null = null;
            if (this.resumeWireBaseline) {
                const boundary = await this.lockBoundaryFor(wirePath, wireStats);
                if (boundary === 'replaced' || boundary === null) {
                    continue;
                }
                resumeLockedStats = boundary;
            }

            if (this.resumeSessionId && this.resumeWireBaseline && resumeLockedStats) {
                const baseline = this.resumeWireBaseline;
                if (resumeLockedStats.size < baseline.size) {
                    // A truncation or incomplete rewrite can land between polls.
                    // Keep polling until the journal holds at least one complete
                    // record that shows a change from the baseline.
                    if (resumeLockedStats.size === 0) {
                        continue;
                    }
                    const currentContent = await this.readCompleteWireRecord(wirePath);
                    if (currentContent === null) {
                        continue;
                    }
                    if (baseline.content !== null
                        && baseline.content.length >= currentContent.length
                        && baseline.content.subarray(0, currentContent.length).equals(currentContent)) {
                        continue;
                    }
                    if (baseline.content === null) {
                        continue;
                    }
                } else if (resumeLockedStats.size === baseline.size) {
                    if (resumeLockedStats.mtimeMs === baseline.mtimeMs
                        && resumeLockedStats.dev === baseline.device
                        && resumeLockedStats.ino === baseline.inode) {
                        // Same file identity at the same size and mtime: nothing to publish.
                        continue;
                    }
                    // Same size does not prove a change: a replacement can carry a
                    // new inode or restored mtime. Both fingerprints must be readable
                    // and differ before this journal may publish, so a replacement
                    // that cannot be read keeps polling instead of confirming the
                    // resume by fallback.
                    if (baseline.prefixHash === null) {
                        continue;
                    }
                    // Rehashing the whole journal on every poll costs a full read
                    // while the resumed TUI stays idle, so a confirmed identical
                    // comparison is reused until the file identity changes.
                    if (this.matchesIdenticalCache(resumeLockedStats)) {
                        continue;
                    }
                    const prefixHash = await hashKimiWirePrefix(wirePath, baseline.size);
                    if (prefixHash === null) {
                        continue;
                    }
                    if (prefixHash === baseline.prefixHash) {
                        this.identicalReplacement = {
                            device: resumeLockedStats.dev,
                            inode: resumeLockedStats.ino,
                            size: resumeLockedStats.size,
                            mtimeMs: resumeLockedStats.mtimeMs,
                            ctimeMs: resumeLockedStats.ctimeMs
                        };
                        continue;
                    }
                } else {
                    // Larger than baseline: the journal grew. Require at least
                    // one complete record so a partial write does not publish.
                    const complete = await this.readCompleteWireRecord(wirePath);
                    if (complete === null) {
                        continue;
                    }
                }
            }

            candidates.push({
                sessionId: entry.name,
                wirePath,
                statePath,
                ...(this.resumeWireBaseline && resumeLockedStats && this.lockBoundary ? {
                    wireBaseline: {
                        device: this.resumeWireBaseline.device,
                        inode: this.resumeWireBaseline.inode,
                        offset: this.resumeWireBaseline.size,
                        prefixHash: this.resumeWireBaseline.prefixHash,
                        lockedSize: this.lockBoundary.size
                    }
                } : {})
            });
        }
        return candidates;
    }

    /**
     * The journal boundary for a session whose lock names this launch. The
     * boundary is recorded on the first such poll and reused on every later
     * one, so an append made between two settled polls stays after the
     * boundary and is mirrored. It is the end of the last complete record at
     * or before the size measured after the lock read, so a record still being
     * written at that moment is read from its start. Returns 'replaced' when
     * the journal is no longer the file the recorded boundary belongs to, so
     * the poll skips it, and null when the boundary cannot be measured. Every
     * skip is logged so a journal that stays unreadable is not retried silently.
     */
    private async lockBoundaryFor(wirePath: string, before: Stats): Promise<Stats | 'replaced' | null> {
        const recorded = this.lockBoundary;
        if (recorded && recorded.device === before.dev && recorded.inode === before.ino) {
            return before;
        }
        if (recorded) {
            // A later journal is not the one the boundary was recorded against.
            this.lockBoundary = null;
        }
        let after: Stats | null = null;
        let failure: unknown = null;
        try {
            after = await stat(wirePath);
        } catch (error) {
            failure = error;
        }
        if (failure !== null || after === null || !after.isFile()) {
            logger.debug(
                `[kimi-wire-locator] Could not measure resumed kimi journal at ${wirePath}; skipping this poll`,
                failure ?? 'not a regular file'
            );
            return null;
        }
        if (after.dev !== before.dev || after.ino !== before.ino) {
            // The journal read here is not the one whose size was measured; the
            // next poll measures the replacement instead.
            logger.debug(`[kimi-wire-locator] Resumed kimi journal was replaced at ${wirePath}; skipping this poll`);
            return 'replaced';
        }
        const size = await this.completeRecordEnd(wirePath, after.size);
        if (size === null) {
            logger.debug(
                `[kimi-wire-locator] Could not find a record boundary in resumed kimi journal at ${wirePath}; skipping this poll`
            );
            return null;
        }
        this.lockBoundary = { device: after.dev, inode: after.ino, size };
        return after;
    }

    /**
     * End of the last complete record at or before `size`: one past the last
     * newline at or before that point. Scans backward in chunks so a complete
     * record earlier than the last tail window is still found. Returns 0 only
     * when no complete record ends before `size`. Returns null when the
     * boundary cannot be measured, so the poll retries fail-closed.
     */
    private async completeRecordEnd(wirePath: string, size: number): Promise<number | null> {
        let end = size;
        while (end > 0) {
            const from = Math.max(0, end - RECORD_BOUNDARY_TAIL_BYTES);
            const length = end - from;
            let chunk: Buffer;
            try {
                chunk = await readFileRange(wirePath, from, length);
            } catch (error) {
                logger.debug(`[kimi-wire-locator] Failed to read the tail of ${wirePath}: ${error}`);
                return null;
            }
            const newline = chunk.lastIndexOf(0x0a);
            if (newline !== -1) {
                return from + newline + 1;
            }
            if (from === 0) {
                return 0;
            }
            end = from;
        }
        return 0;
    }

    private async readCompleteWireRecord(wirePath: string): Promise<Buffer | null> {
        try {
            const content = await readFile(wirePath);
            if (content.length === 0) {
                return null;
            }
            if (content[content.length - 1] !== 0x0a) {
                return null;
            }
            for (let i = 0; i < content.length; i++) {
                if (content[i] !== 0x20 && content[i] !== 0x09 && content[i] !== 0x0a && content[i] !== 0x0d) {
                    return content;
                }
            }
            return null;
        } catch {
            return null;
        }
    }

    private matchesIdenticalCache(stats: { dev: number; ino: number; size: number; mtimeMs: number; ctimeMs: number }): boolean {
        const cached = this.identicalReplacement;
        return Boolean(cached
            && cached.device === stats.dev
            && cached.inode === stats.ino
            && cached.size === stats.size
            && cached.mtimeMs === stats.mtimeMs
            && cached.ctimeMs === stats.ctimeMs);
    }

    private async matchesWorkDir(sessionDir: string): Promise<boolean> {
        try {
            const raw = await readFile(getKimiStatePath(sessionDir), 'utf8');
            const parsed = JSON.parse(raw) as { workDir?: unknown };
            if (typeof parsed.workDir !== 'string' || parsed.workDir.length === 0) {
                return true;
            }
            return normalizePath(parsed.workDir) === this.targetCwd;
        } catch {
            // state.json may not be written yet — do not exclude the candidate.
            return true;
        }
    }
}

function normalizePath(value: string): string {
    const normalized = resolve(value);
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

async function readFileRange(filePath: string, startOffset: number, length: number): Promise<Buffer> {
    const content = Buffer.allocUnsafe(length);
    let bytesRead = 0;
    const handle = await open(filePath, 'r');
    try {
        while (bytesRead < length) {
            const result = await handle.read(content, bytesRead, length - bytesRead, startOffset + bytesRead);
            if (result.bytesRead === 0) break;
            bytesRead += result.bytesRead;
        }
    } finally {
        await handle.close();
    }
    if (bytesRead < length) {
        throw new Error(`Journal ended after ${bytesRead} of ${length} bytes`);
    }
    return content;
}
