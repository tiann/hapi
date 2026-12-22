import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { logger } from '@/ui/logger';

export type ResumeAttemptState = 'starting' | 'started' | 'ended' | 'never_started' | 'fenced' | 'unknown';
export type ResumeAttemptProbeStatus = 'running' | 'ended' | 'never_started' | 'unknown';

export type PersistedResumeAttempt = {
  attemptId: string;
  sessionId: string;
  state: ResumeAttemptState;
  pid?: number;
  processStartMarker?: string;
  bootId?: string;
  updatedAt: number;
};

type ResumeAttemptStoreDeps = {
  filePath: string;
  probeGeneration: (
    pid: number,
    record: { processStartMarker: string; bootId?: string }
  ) => 'verified' | 'quarantined' | 'exited';
  isProcessAlive: (pid: number) => boolean;
  normalizeBootId?: (value: unknown) => string | null;
  now?: () => number;
  maxTerminalRecords?: number;
};

const VALID_STATES = new Set<ResumeAttemptState>([
  'starting',
  'started',
  'ended',
  'never_started',
  'fenced',
  'unknown',
]);

function isTerminalState(state: ResumeAttemptState): boolean {
  return state === 'ended' || state === 'never_started' || state === 'fenced';
}

/**
 * Durable per-attempt resume tracker and fence for runner-launched reopens.
 *
 * - `checkAttempt(attemptId, sessionId)` is strictly non-destructive: it never
 *   stops or signals a live child. When an attemptId has never been accepted by
 *   this runner, it synchronously persists a `fenced` tombstone before returning
 *   `never_started`, preventing any delayed `SpawnHappySession` RPC carrying
 *   that attemptId from ever spawning a child later.
 * - `markSpawning(attemptId)` synchronously persists `starting` immediately
 *   before `spawnHappyCLI`. A crash before `markSpawning` leaves no record on
 *   disk (cleanly recovers as `never_started`), while a crash between
 *   `markSpawning` and `markStarted` recovers as `unknown` (fail-closed).
 */
export class ResumeAttemptStore {
  private readonly records = new Map<string, PersistedResumeAttempt>();
  private readonly persistedIds = new Set<string>();
  private readonly pidToAttemptIds = new Map<number, Set<string>>();
  private readonly maxTerminalRecords: number;
  private readonly now: () => number;

  constructor(private readonly deps: ResumeAttemptStoreDeps) {
    this.maxTerminalRecords = deps.maxTerminalRecords ?? 500;
    this.now = deps.now ?? (() => Date.now());
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    const { filePath, probeGeneration, isProcessAlive, normalizeBootId } = this.deps;
    let changed = false;
    try {
      if (!existsSync(filePath)) return;
      const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
      const list = Array.isArray(parsed) ? parsed : [];
      for (const raw of list) {
        if (!raw || typeof raw !== 'object') continue;
        const attemptId = typeof raw.attemptId === 'string' && raw.attemptId ? raw.attemptId : null;
        const sessionId = typeof raw.sessionId === 'string' ? raw.sessionId : '';
        const state = typeof raw.state === 'string' && VALID_STATES.has(raw.state as ResumeAttemptState)
          ? (raw.state as ResumeAttemptState)
          : null;
        if (!attemptId || !state) continue;

        const pid = typeof raw.pid === 'number' && Number.isInteger(raw.pid) && raw.pid > 0 ? raw.pid : undefined;
        const processStartMarker = typeof raw.processStartMarker === 'string' && raw.processStartMarker
          ? raw.processStartMarker
          : undefined;
        const bootId = normalizeBootId
          ? (normalizeBootId(raw.bootId) ?? undefined)
          : (typeof raw.bootId === 'string' && raw.bootId ? raw.bootId : undefined);
        const updatedAt = typeof raw.updatedAt === 'number' ? raw.updatedAt : this.now();

        let normalizedState: ResumeAttemptState = state;
        if (state === 'starting') {
          // Runner exited after persisting pre-exec marker and before recording PID.
          normalizedState = 'unknown';
          changed = true;
        } else if (state === 'started') {
          if (pid === undefined) {
            normalizedState = 'unknown';
            changed = true;
          } else if (processStartMarker) {
            const gen = probeGeneration(pid, { processStartMarker, bootId });
            if (gen === 'exited') {
              normalizedState = 'ended';
              changed = true;
            }
          } else if (!isProcessAlive(pid)) {
            normalizedState = 'ended';
            changed = true;
          } else {
            // Live PID without start marker after restart: cannot prove generation.
            normalizedState = 'unknown';
            changed = true;
          }
        }

        const record: PersistedResumeAttempt = {
          attemptId,
          sessionId,
          state: normalizedState,
          ...(normalizedState === 'started' && pid !== undefined ? { pid } : {}),
          ...(normalizedState === 'started' && processStartMarker ? { processStartMarker } : {}),
          ...(normalizedState === 'started' && bootId ? { bootId } : {}),
          updatedAt,
        };
        this.records.set(attemptId, record);
        this.persistedIds.add(attemptId);
        if (record.state === 'started' && record.pid !== undefined) {
          this.indexPid(record.pid, attemptId);
        }
      }
    } catch (error) {
      logger.debug('[RUNNER RUN] Failed to load persisted resume attempts:', error);
    }

    if (changed) {
      this.persist();
    }
  }

  private indexPid(pid: number, attemptId: string): void {
    let set = this.pidToAttemptIds.get(pid);
    if (!set) {
      set = new Set();
      this.pidToAttemptIds.set(pid, set);
    }
    set.add(attemptId);
  }

  private unindexPid(pid: number, attemptId: string): void {
    const set = this.pidToAttemptIds.get(pid);
    if (!set) return;
    set.delete(attemptId);
    if (set.size === 0) {
      this.pidToAttemptIds.delete(pid);
    }
  }

  private pruneTerminalRecords(): void {
    const terminal: PersistedResumeAttempt[] = [];
    for (const id of this.persistedIds) {
      const rec = this.records.get(id);
      if (rec && isTerminalState(rec.state)) {
        terminal.push(rec);
      }
    }
    if (terminal.length <= this.maxTerminalRecords) return;
    terminal.sort((a, b) => a.updatedAt - b.updatedAt);
    const excess = terminal.length - this.maxTerminalRecords;
    for (let i = 0; i < excess; i += 1) {
      const id = terminal[i].attemptId;
      this.records.delete(id);
      this.persistedIds.delete(id);
    }
  }

  private persist(): boolean {
    this.pruneTerminalRecords();
    const payload: PersistedResumeAttempt[] = [];
    for (const id of this.persistedIds) {
      const rec = this.records.get(id);
      if (rec) payload.push(rec);
    }
    const tmp = `${this.deps.filePath}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify(payload));
      renameSync(tmp, this.deps.filePath);
      return true;
    } catch (error) {
      logger.debug('[RUNNER RUN] Failed to persist resume attempts:', error);
      return false;
    }
  }

  /**
   * Registers an accepted attempt in memory before pre-exec awaits.
   * Returns `false` if this attempt was already fenced or finalized.
   */
  beginAttempt(attemptId: string, sessionId: string): boolean {
    const existing = this.records.get(attemptId);
    if (existing) {
      if (existing.state === 'fenced' || existing.state === 'ended' || existing.state === 'never_started') {
        return false;
      }
      return true;
    }
    this.records.set(attemptId, {
      attemptId,
      sessionId,
      state: 'starting',
      updatedAt: this.now(),
    });
    return true;
  }

  /**
   * Synchronously persists `starting` immediately before `spawnHappyCLI`.
   * Returns `false` if the attempt was fenced before exec.
   */
  markSpawning(attemptId: string): boolean {
    const existing = this.records.get(attemptId);
    if (!existing || existing.state === 'fenced' || existing.state === 'ended' || existing.state === 'never_started') {
      return false;
    }
    existing.state = 'starting';
    existing.updatedAt = this.now();
    this.persistedIds.add(attemptId);
    this.persist();
    return true;
  }

  markStarted(
    attemptId: string,
    info: { pid: number; processStartMarker?: string; bootId?: string }
  ): void {
    const existing = this.records.get(attemptId);
    if (!existing) return;
    if (existing.pid !== undefined && existing.pid !== info.pid) {
      this.unindexPid(existing.pid, attemptId);
    }
    existing.state = 'started';
    existing.pid = info.pid;
    existing.processStartMarker = info.processStartMarker;
    existing.bootId = info.bootId;
    existing.updatedAt = this.now();
    this.indexPid(info.pid, attemptId);
    this.persistedIds.add(attemptId);
    this.persist();
  }

  markNeverStarted(attemptId: string): void {
    const existing = this.records.get(attemptId);
    if (!existing) return;
    if (existing.state === 'started' || existing.state === 'ended' || existing.state === 'fenced') {
      return;
    }
    existing.state = 'never_started';
    existing.pid = undefined;
    existing.processStartMarker = undefined;
    existing.bootId = undefined;
    existing.updatedAt = this.now();
    this.persistedIds.add(attemptId);
    this.persist();
  }

  markEnded(attemptId: string): void {
    const existing = this.records.get(attemptId);
    if (!existing) return;
    if (existing.pid !== undefined) {
      this.unindexPid(existing.pid, attemptId);
    }
    if (existing.state === 'ended') return;
    existing.state = 'ended';
    existing.pid = undefined;
    existing.processStartMarker = undefined;
    existing.bootId = undefined;
    existing.updatedAt = this.now();
    this.persistedIds.add(attemptId);
    this.persist();
  }

  markEndedByPid(pid: number): void {
    const attemptIds = this.pidToAttemptIds.get(pid);
    if (!attemptIds || attemptIds.size === 0) return;
    const ids = [...attemptIds];
    this.pidToAttemptIds.delete(pid);
    let dirty = false;
    const now = this.now();
    for (const attemptId of ids) {
      const record = this.records.get(attemptId);
      if (!record || record.state === 'ended') continue;
      record.state = 'ended';
      record.pid = undefined;
      record.processStartMarker = undefined;
      record.bootId = undefined;
      record.updatedAt = now;
      this.persistedIds.add(attemptId);
      dirty = true;
    }
    if (dirty) {
      this.persist();
    }
  }

  /**
   * Reconciles an attempt that is still in `starting` after `spawnSession`
   * resolves (e.g. pre-exec rejection, or deduplicator returning an already
   * running child without invoking `spawnSessionOnce`).
   */
  finalizeIfStillStarting(
    attemptId: string,
    opts: {
      childStartedFalse: boolean;
      succeeded: boolean;
      findLivePid: () => { pid: number; processStartMarker?: string; bootId?: string } | null;
    }
  ): void {
    const existing = this.records.get(attemptId);
    if (!existing || existing.state !== 'starting') return;

    if (opts.childStartedFalse) {
      this.markNeverStarted(attemptId);
      return;
    }

    const live = opts.findLivePid();
    if (live) {
      this.markStarted(attemptId, live);
      return;
    }

    if (opts.succeeded) {
      this.markEnded(attemptId);
    } else if (!this.persistedIds.has(attemptId)) {
      this.markNeverStarted(attemptId);
    } else {
      // `markSpawning` ran but no live PID exists and no explicit `childStarted: false`
      // was returned — fail closed as `unknown`.
      existing.state = 'unknown';
      existing.updatedAt = this.now();
      this.persist();
    }
  }

  /**
   * Non-destructive attempt probe with fencing for unseen attempt IDs.
   */
  checkAttempt(attemptId: string, sessionId: string): ResumeAttemptProbeStatus {
    const record = this.records.get(attemptId);
    if (!record) {
      this.records.set(attemptId, {
        attemptId,
        sessionId,
        state: 'fenced',
        updatedAt: this.now(),
      });
      this.persistedIds.add(attemptId);
      if (!this.persist()) {
        this.persistedIds.delete(attemptId);
        // Keep the in-memory fence so this runner process will still reject a
        // late RPC, but fail closed until the fence is durably persisted.
        return 'unknown';
      }
      return 'never_started';
    }

    switch (record.state) {
      case 'fenced':
        if (!this.persistedIds.has(attemptId)) {
          this.persistedIds.add(attemptId);
          if (!this.persist()) {
            this.persistedIds.delete(attemptId);
            return 'unknown';
          }
        }
        return 'never_started';
      case 'never_started':
        return 'never_started';
      case 'ended':
        return 'ended';
      case 'starting':
        return 'running';
      case 'unknown':
        return 'unknown';
      case 'started': {
        if (record.pid === undefined) {
          return 'unknown';
        }
        if (record.processStartMarker) {
          const generation = this.deps.probeGeneration(record.pid, {
            processStartMarker: record.processStartMarker,
            bootId: record.bootId,
          });
          if (generation === 'exited') {
            this.markEnded(attemptId);
            return 'ended';
          }
          return 'running';
        }
        if (!this.deps.isProcessAlive(record.pid)) {
          this.markEnded(attemptId);
          return 'ended';
        }
        return 'running';
      }
    }
  }
}
