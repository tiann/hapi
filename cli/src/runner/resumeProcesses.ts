import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import { configuration } from '@/configuration';
import { logger } from '@/ui/logger';
import { getSystemBootId, isWindows, normalizeBootId, stopLeftoverProcesses, type LeftoverProcess } from '@/utils/process';
import { buildChildExitNotices } from './childExitNotice';

export type PersistedResumeProcess = {
  requestedSessionId: string;
  confirmedSessionId?: string;
  pid: number;
  processStartMarker: string;
  bootId?: string;
  // Agent flavor, so a recovered process can skip OpenCode-only stop preparation.
  flavor?: string;
  // An earlier start found it gone. Its PID may belong to another process by now.
  exited?: true;
  // It died by itself, not with the machine.
  killed?: true;
  // When a runner last verified that it was alive.
  aliveAt?: number;
  // What it started and what could not be stopped yet (see stopLeftoverProcesses).
  leftovers?: LeftoverProcess[];
};

export const getResumeProcessFile = (): string => `${configuration.runnerStateFile}.resume-processes.json`;

export function readResumeProcesses(): PersistedResumeProcess[] {
  try {
    const file = getResumeProcessFile();
    if (!existsSync(file)) return [];
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    const records = Array.isArray(parsed) ? parsed : [];
    return records.flatMap((record): PersistedResumeProcess[] => {
      const requestedSessionId = typeof record?.requestedSessionId === 'string'
        ? record.requestedSessionId
        : typeof record?.sessionId === 'string'
          ? record.sessionId
          : null;
      if (!requestedSessionId || typeof record.pid !== 'number' || typeof record.processStartMarker !== 'string') return [];
      return [{
        requestedSessionId,
        confirmedSessionId: typeof record.confirmedSessionId === 'string' ? record.confirmedSessionId : undefined,
        pid: record.pid,
        processStartMarker: record.processStartMarker,
        bootId: normalizeBootId(record.bootId) ?? undefined,
        flavor: typeof record.flavor === 'string' ? record.flavor : undefined,
        exited: record.exited === true || undefined,
        killed: record.killed === true || undefined,
        aliveAt: typeof record.aliveAt === 'number' ? record.aliveAt : undefined,
        leftovers: Array.isArray(record.leftovers) ? record.leftovers : undefined,
      }];
    });
  } catch (error) {
    logger.debug('[RUNNER RUN] Failed to load persisted resume processes:', error);
    return [];
  }
}

export function isFromEarlierBoot(record: PersistedResumeProcess): boolean {
  const bootId = getSystemBootId();
  // Only Linux has boot IDs.
  if (record.bootId && bootId) return record.bootId !== bootId;
  return record.aliveAt !== undefined && record.aliveAt < Date.now() - os.uptime() * 1000;
}

export function describeLeftoverAgent({ pid, leftovers }: PersistedResumeProcess): string {
  const left = leftovers?.length ? `PID ${leftovers.map(([leftover]) => leftover).join(', ')}`
    : isWindows() ? `what PID ${pid} started` : `process group ${pid}`;
  return `The agent of this session's last process (PID ${pid}) may still be running. End ${left}, then try again.`;
}

/**
 * For opening a session without the runner, which may be down or not have
 * noticed yet that the session's process is gone: stops the agent that this
 * process left running. Throws if the agent may still be there.
 */
export async function stopLeftoverAgent(sessionId: string): Promise<void> {
  for (const record of readResumeProcesses()) {
    const sessionIds = buildChildExitNotices(record, { intentional: false }).map(({ sid }) => sid);
    if (!sessionIds.includes(sessionId) || record.exited || isFromEarlierBoot(record)) continue;
    let { leftovers } = record;
    const isGone = await stopLeftoverProcesses(record.pid, { aliveAt: record.aliveAt ?? 0, sessionIds, leftovers },
      (found) => { leftovers = found; });
    if (!isGone) throw new Error(describeLeftoverAgent({ ...record, leftovers }));
  }
}
