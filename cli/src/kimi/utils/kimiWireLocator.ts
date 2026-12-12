import { createHash } from 'node:crypto';
import { open, readdir, readFile, stat } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { join, resolve } from 'node:path';
import { logger } from '@/ui/logger';
import { getKimiCodeHome } from './config';
import type { KimiWireBaseline } from './kimiWireFingerprint';
import { readKimiSessionLock, type KimiSessionLock } from './kimiSessionLock';
import { createChildSubtreeMatcher, type ChildSubtreeMatcher } from './kimiChildProcessTree';

export type LocatedKimiWire = {
    sessionId: string;
    wirePath: string;
    statePath: string;
    wireBaseline?: KimiWireBaseline;
};

export type KimiWireLocator = {
    /** Captures pre-existing session dirs right before spawning the TUI. No-op after leaving idle. */
    prepare: (signal?: AbortSignal) => Promise<void>;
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
        prepare: (signal?: AbortSignal) => locator.prepare(signal),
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
    // Acquisition (lock) observed for resumed session: resets when startedAt/token changes.
    private acceptedAcquisition: { pid: number; startedAt: number; token?: string } | null = null;
    private acquisitionAnchor: { device: number; inode: number; offset: number } | null = null;
    private interval: ReturnType<typeof setInterval> | null = null;
    private preparePromise: Promise<void> | null = null;
    private scanPromise: Promise<void> | null = null;
    private state: LocatorState = 'idle';
    private scanAbortController: AbortController | null = null;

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

    async prepare(signal?: AbortSignal): Promise<void> {
        if (this.state !== 'idle') {
            return;
        }
        if (this.preparePromise) {
            return this.preparePromise;
        }
        const task = this.captureBaseline(signal).catch((error) => {
            if (signal?.aborted) return;
            logger.debug('[kimi-wire-locator] Failed to prepare baseline', error);
        });
        // A filesystem call that is not abortable can block baseline capture;
        // race it so an aborted preparation no longer holds the launch or the switch.
        const pending = signal
            ? Promise.race([task, abortedList(signal, task)]).then(() => undefined)
            : task;
        this.preparePromise = pending;
        try {
            await pending;
        } finally {
            this.preparePromise = null;
        }
    }

    private async captureBaseline(signal?: AbortSignal): Promise<void> {
        this.startupTimestampMs = this.configuredStartupTimestampMs ?? Date.now();
        if (signal?.aborted) return;
        if (!this.resumeSessionId) {
            // Snapshot pre-existing sessions: only directories that appear
            // AFTER prepare() may belong to the process hapi is about to spawn.
            try {
                const entries = await readdir(this.workspaceDir, { withFileTypes: true });
                // A directory listing that completes after abort must not contribute
                // to the snapshot or move the locator out of idle.
                if (signal?.aborted) return;
                for (const entry of entries) {
                    if (entry.isDirectory() && entry.name.startsWith('session_')) {
                        this.initialSessionIds.add(entry.name);
                    }
                }
            } catch {
                // Workspace dir does not exist yet — nothing to exclude.
            }
        }
        if (signal?.aborted || this.state !== 'idle') {
            return;
        }
        this.state = 'snapshotted';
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
        if (this.scanAbortController) {
            this.scanAbortController.abort();
        }
        const pendingPrepare = this.preparePromise;
        if (pendingPrepare) {
            await pendingPrepare.catch(() => {});
        }
        const pendingScan = this.scanPromise;
        if (pendingScan) {
            await pendingScan.catch(() => {});
        }
        this.scanAbortController = null;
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
        this.scanAbortController = new AbortController();
        const signal = this.scanAbortController.signal;
        this.scanPromise = this.runScan(signal);
        try {
            await this.scanPromise;
        } finally {
            this.scanPromise = null;
            if (this.scanAbortController?.signal === signal) {
                this.scanAbortController = null;
            }
        }
    }

    private async runScan(signal: AbortSignal): Promise<void> {
        if (this.state !== 'active') {
            return;
        }
        if (signal.aborted) return;
        if (this.childPid === null) {
            return;
        }
        const subtree = createChildSubtreeMatcher(this.childPid, signal);
        // Race the scan against abort so cleanup resolves promptly even when a
        // candidate is blocked on I/O that is not itself abortable (stat, lock read).
        const work = this.listCandidates(subtree, signal);
        work.catch(() => {});
        const owned = await Promise.race([work, abortedList(signal, work)]);
        if (owned === null || signal.aborted || this.state !== 'active' || owned.length === 0) {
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

    private async lockMatchesLaunch(sessionId: string, subtree: ChildSubtreeMatcher): Promise<KimiSessionLock | null> {
        const lock: KimiSessionLock | null = await readKimiSessionLock(sessionId);
        if (lock === null) {
            return null;
        }
        if (lock.startedAt < this.startupTimestampMs - STARTUP_GRACE_MS) {
            return null;
        }
        const matches = await subtree.matches(lock.pid);
        return matches ? lock : null;
    }

    private async listCandidates(subtree: ChildSubtreeMatcher, signal: AbortSignal): Promise<LocatedKimiWire[]> {
        let entries;
        try {
            entries = await readdir(this.workspaceDir, { withFileTypes: true });
        } catch {
            return [];
        }

        const candidates: LocatedKimiWire[] = [];
        for (const entry of entries) {
            if (signal.aborted) return [];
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

            const lock = await this.lockMatchesLaunch(entry.name, subtree);
            if (!lock) {
                continue;
            }

            if (this.resumeSessionId) {
                // Check if acquisition changed (new startedAt or token)
                const sameAcquisition = this.acceptedAcquisition
                    && this.acceptedAcquisition.pid === lock.pid
                    && this.acceptedAcquisition.startedAt === lock.startedAt
                    && this.acceptedAcquisition.token === lock.token;
                if (!sameAcquisition) {
                    // New acquisition: measure anchor (end of last complete record)
                    const anchorOffset = await this.completeRecordEnd(wirePath, wireStats.size, signal);
                    if (anchorOffset === null) {
                        if (!signal.aborted) {
                            logger.debug(`[kimi-wire-locator] Could not find a record boundary in resumed kimi journal at ${wirePath}; skipping this poll`);
                        }
                        continue;
                    }
                    this.acceptedAcquisition = { pid: lock.pid, startedAt: lock.startedAt, token: lock.token };
                    this.acquisitionAnchor = { device: wireStats.dev, inode: wireStats.ino, offset: anchorOffset };
                } else if (!this.acquisitionAnchor) {
                    // Should not happen, but be safe: recompute
                    const anchorOffset = await this.completeRecordEnd(wirePath, wireStats.size, signal);
                    if (anchorOffset === null) {
                        continue;
                    }
                    this.acquisitionAnchor = { device: wireStats.dev, inode: wireStats.ino, offset: anchorOffset };
                }
                // If file identity changed since anchor was set, we still publish but anchor device/inode is from old file.
                // The scanner will handle: if identity doesn't match, start from 0 and time filter decides.
                const anchor = this.acquisitionAnchor;
                candidates.push({
                    sessionId: entry.name,
                    wirePath,
                    statePath,
                    wireBaseline: {
                        device: anchor!.device,
                        inode: anchor!.inode,
                        offset: anchor!.offset,
                        acquisitionStartedAt: lock.startedAt
                    }
                });
            } else {
                candidates.push({
                    sessionId: entry.name,
                    wirePath,
                    statePath
                });
            }
        }
        return candidates;
    }

    /**
     * End of the last complete record at or before `size`: one past the last
     * newline at or before that point. Scans backward in chunks so a complete
     * record earlier than the last tail window is still found. Returns 0 only
     * when no complete record ends before `size`. Returns null when the
     * boundary cannot be measured, so the poll retries fail-closed.
     */
    private async completeRecordEnd(wirePath: string, size: number, signal?: AbortSignal): Promise<number | null> {
        let end = size;
        while (end > 0) {
            if (signal?.aborted) return null;
            const from = Math.max(0, end - RECORD_BOUNDARY_TAIL_BYTES);
            const length = end - from;
            let chunk: Buffer;
            try {
                chunk = await readFileRange(wirePath, from, length, signal);
            } catch (error) {
                if (signal?.aborted) return null;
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

/** Resolves null when the signal aborts; never rejects. */
function abortedList(signal: AbortSignal, work?: Promise<unknown>): Promise<null> {
    if (signal.aborted) return Promise.resolve(null);
    return new Promise((resolve) => {
        const onAbort = (): void => {
            signal.removeEventListener('abort', onAbort);
            resolve(null);
        };
        signal.addEventListener('abort', onAbort, { once: true });
        // Drop the listener as soon as the raced work settles; an inert listener
        // would otherwise accumulate for a signal that outlives the poll.
        if (work) {
            const clear = (): void => signal.removeEventListener('abort', onAbort);
            work.then(clear, clear);
        }
    });
}

async function readFileRange(filePath: string, startOffset: number, length: number, signal?: AbortSignal): Promise<Buffer> {
    if (signal?.aborted) throw new Error('aborted');
    const content = Buffer.allocUnsafe(length);
    let bytesRead = 0;
    const handle = await open(filePath, 'r');
    try {
        while (bytesRead < length) {
            if (signal?.aborted) throw new Error('aborted');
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
