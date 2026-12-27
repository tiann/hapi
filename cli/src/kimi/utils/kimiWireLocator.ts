import { createHash } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { logger } from '@/ui/logger';
import { collectProcessTreePids } from '@/utils/process';
import { getKimiCodeHome } from './config';

export type LocatedKimiWire = {
    sessionId: string;
    wirePath: string;
    statePath: string;
};

export type KimiWireLocator = {
    prepare: () => Promise<void>;
    start: (childPid?: number) => void;
    stop: () => void;
    cleanup: () => Promise<void>;
};

type KimiWireLocatorOptions = {
    cwd: string;
    startupTimestampMs: number;
    resumeSessionId?: string | null;
    intervalMs?: number;
    onLocated: (located: LocatedKimiWire) => void;
    onAmbiguous?: (sessionIds: string[]) => void;
};

const DEFAULT_LOCATOR_INTERVAL_MS = 500;
// Grace for filesystem timestamp skew between hapi recording its launch time
// and kimi-code creating the session directory right after.
const STARTUP_GRACE_MS = 2000;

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
 * its wire transcript and state paths. Mirrors the codex transcript locator: sessions
 * created before hapi's launch are ignored; multiple fresh candidates are
 * treated as ambiguous rather than attaching to the wrong session.
 */
export function createKimiWireLocator(options: KimiWireLocatorOptions): KimiWireLocator {
    const locator = new KimiWireLocatorImpl(options);
    return {
        prepare: () => locator.prepare(),
        start: (childPid?: number) => locator.start(childPid),
        stop: () => locator.stop(),
        cleanup: () => locator.cleanup()
    };
}

class KimiWireLocatorImpl {
    private readonly workspaceDir: string;
    private readonly targetCwd: string;
    private readonly startupTimestampMs: number;
    private readonly resumeSessionId: string | null;
    private readonly intervalMs: number;
    private readonly onLocated: KimiWireLocatorOptions['onLocated'];
    private readonly onAmbiguous?: KimiWireLocatorOptions['onAmbiguous'];
    private readonly initialSessionIds = new Set<string>();
    private childPid: number | null = null;
    private prepared = false;
    private interval: ReturnType<typeof setInterval> | null = null;
    private scanPromise: Promise<void> | null = null;
    private stopped = false;

    constructor(options: KimiWireLocatorOptions) {
        this.workspaceDir = getKimiWorkspaceDir(options.cwd);
        this.targetCwd = normalizePath(options.cwd);
        this.startupTimestampMs = options.startupTimestampMs;
        this.resumeSessionId = options.resumeSessionId ?? null;
        this.intervalMs = options.intervalMs ?? DEFAULT_LOCATOR_INTERVAL_MS;
        this.onLocated = options.onLocated;
        this.onAmbiguous = options.onAmbiguous;
    }

    async prepare(): Promise<void> {
        if (this.stopped || this.prepared) return;
        this.prepared = true;
        if (!this.resumeSessionId) {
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
    }

    start(childPid?: number): void {
        if (this.stopped || this.interval) return;
        if (typeof childPid !== 'number' || !Number.isSafeInteger(childPid) || childPid <= 0) {
            return;
        }
        this.childPid = childPid;
        this.interval = setInterval(() => void this.scan(), this.intervalMs);
        this.interval.unref?.();
    }

    stop(): void {
        this.stopped = true;
        if (this.interval) {
            clearInterval(this.interval);
            this.interval = null;
        }
    }

    async cleanup(): Promise<void> {
        this.stop();
        await this.scanPromise?.catch(() => {});
    }

    private async scan(): Promise<void> {
        if (this.stopped || this.scanPromise) {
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
        const candidates = await this.listCandidates();
        if (this.stopped || candidates.length === 0) {
            return;
        }

        if (candidates.length > 1) {
            logger.warn(
                `[kimi-wire-locator] Ambiguous kimi sessions (${candidates.length} fresh candidates); refusing attachment`,
                candidates.map((candidate) => candidate.sessionId)
            );
            this.stop();
            this.onAmbiguous?.(candidates.map((candidate) => candidate.sessionId));
            return;
        }

        const [located] = candidates;
        logger.debug(`[kimi-wire-locator] Located ${located.sessionId} at ${located.wirePath}`);
        this.stop();
        this.onLocated(located);
    }

    private async listCandidates(): Promise<LocatedKimiWire[]> {
        const childPid = this.childPid;
        if (!childPid) {
            return [];
        }
        let entries;
        try {
            entries = await readdir(this.workspaceDir, { withFileTypes: true });
        } catch {
            return [];
        }

        let subtreePids: Set<number> | null | undefined;
        const isChildPid = (pid: number): boolean => {
            if (pid === childPid) return true;
            if (subtreePids === undefined) {
                const tree = collectProcessTreePids(childPid);
                subtreePids = tree === 'scan_failed' ? null : new Set(tree);
            }
            return subtreePids?.has(pid) ?? false;
        };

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
            const wireStats = await stat(wirePath).catch(() => null);
            if (!wireStats || !wireStats.isFile()) {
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

            if (!(await this.isOwnedByChild(entry.name, sessionDir, isChildPid))) {
                continue;
            }

            candidates.push({ sessionId: entry.name, wirePath, statePath });
        }
        return candidates;
    }

    /** Requires a local presence marker (kimi-code 2.8+) or session lock (2.3.0+) owned by our child tree. */
    private async isOwnedByChild(
        sessionId: string,
        sessionDir: string,
        isChildPid: (pid: number) => boolean
    ): Promise<boolean> {
        const presenceDir = join(sessionDir, 'presence');
        const presenceFiles = await readdir(presenceDir).catch(() => null);
        if (presenceFiles) {
            for (const name of presenceFiles) {
                if (name.endsWith('.json') && await this.matchesOwnerMarker(join(presenceDir, name), isChildPid)) {
                    return true;
                }
            }
        }
        const lockPath = join(getKimiCodeHome(), 'locks', 'sessions', `${sessionId}.lock`);
        return this.matchesOwnerMarker(lockPath, isChildPid);
    }

    private async matchesOwnerMarker(
        filePath: string,
        isChildPid: (pid: number) => boolean
    ): Promise<boolean> {
        let raw: string;
        try {
            raw = await readFile(filePath, 'utf8');
        } catch {
            return false;
        }
        try {
            const parsed = JSON.parse(raw) as { pid?: unknown; startedAt?: unknown; hostname?: unknown };
            if (typeof parsed.pid !== 'number' || !Number.isSafeInteger(parsed.pid) || parsed.pid <= 0) {
                return false;
            }
            if (typeof parsed.startedAt !== 'number' || !Number.isFinite(parsed.startedAt)) {
                return false;
            }
            if (parsed.startedAt < this.startupTimestampMs - STARTUP_GRACE_MS) {
                return false;
            }
            if (
                parsed.hostname !== undefined
                && (typeof parsed.hostname !== 'string' || (parsed.hostname.length > 0 && parsed.hostname !== hostname()))
            ) {
                return false;
            }
            return isChildPid(parsed.pid);
        } catch {
            return false;
        }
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
