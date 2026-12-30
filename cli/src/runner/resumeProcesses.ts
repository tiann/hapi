import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import type { LocalResumePrepareRequest } from '@hapi/protocol';
import { readRuntimes } from '@/codex/shared/registry';
import { configuration } from '@/configuration';
import { readRunnerState } from '@/persistence';
import { logger } from '@/ui/logger';
import {
  getHapiRunnerProcessIdentity, getProcessStartMarker, getSystemBootId, isGone, isWindows, normalizeBootId,
  probeLeftoverProcesses, stopLeftoverProcesses, type LeftoverProcess, type Moment
} from '@/utils/process';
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
  lastSeen?: Moment;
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
        lastSeen: typeof record.lastSeen?.time === 'number' && typeof record.lastSeen.uptime === 'number' ? record.lastSeen : undefined,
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
  if (!record.lastSeen) return false;
  if (os.uptime() < record.lastSeen.uptime) return true;
  // It may also be the clock that was set forward.
  return record.lastSeen.time < Date.now() - os.uptime() * 1000
    && probeLeftoverProcesses(record.pid) === 'none' && readLeftovers(record).length === 0;
}

/**
 * What a killed process had started and what could not be stopped yet (see
 * stopLeftoverProcesses). It has a file of its own because both the runner and
 * `hapi resume` write it.
 */
const getLeftoversFile = ({ pid, processStartMarker }: PersistedResumeProcess): string =>
  `${configuration.runnerStateFile}.leftovers.${pid}-${processStartMarker.replace(/\W+/g, '-')}.json`;

function readLeftovers(record: PersistedResumeProcess): LeftoverProcess[] {
  try {
    return JSON.parse(readFileSync(getLeftoversFile(record), 'utf8'));
  } catch {
    return [];
  }
}

function writeLeftovers(record: PersistedResumeProcess, leftovers: LeftoverProcess[]): void {
  const file = getLeftoversFile(record);
  if (leftovers.length === 0) {
    rmSync(file, { force: true });
    return;
  }
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(leftovers));
  renameSync(tmp, file);
}

export function forgetLeftovers(record: PersistedResumeProcess): void {
  try {
    writeLeftovers(record, []);
  } catch (error) {
    logger.debug('[RUNNER RUN] Failed to delete the list of leftover processes:', error);
  }
}

/** Codex's app-server serves several sessions, so it does not carry the ID of one. Its runtime keeps a record of it. */
async function findCodexServer({ pid, processStartMarker }: PersistedResumeProcess): Promise<number | undefined> {
  const runtime = (await readRuntimes()).find((candidate) => candidate.pid === pid && candidate.marker === processStartMarker);
  const { serverPid, serverMarker } = runtime ?? {};
  return serverPid && getProcessStartMarker(serverPid) === serverMarker ? serverPid : undefined;
}

/** Stops what the killed process of a record left running. Resolves to false if something may still be running. */
export async function stopLeftoversOf(record: PersistedResumeProcess, runnerPid?: number): Promise<boolean> {
  return stopLeftoverProcesses(record.pid, {
    lastSeen: record.lastSeen,
    sessionIds: buildChildExitNotices(record, { intentional: false }).map(({ sid }) => sid),
    serverPid: await findCodexServer(record),
    runnerPid,
  }, {
    read: () => readLeftovers(record),
    write: (leftovers) => writeLeftovers(record, leftovers),
  });
}

export function describeLeftoverAgent(record: PersistedResumeProcess): string {
  const { pid } = record;
  const leftovers = readLeftovers(record);
  const left = leftovers.length > 0 ? `PID ${leftovers.map(([leftover]) => leftover).join(', ')}`
    : isWindows() ? `what PID ${pid} started` : `process group ${pid}`;
  return `The agent of this session's last process (PID ${pid}) may still be running. End ${left}, then try again.`;
}

/** Undefined if no runner is running. */
async function findRunner(): Promise<number | undefined> {
  const { pid } = await readRunnerState() ?? {};
  return pid && ['runner', 'unknown'].includes(getHapiRunnerProcessIdentity(pid)) ? pid : undefined;
}

/**
 * For opening a session without the runner, which may be down or not have
 * noticed yet that the session's process is gone: stops the agent that this
 * process left running. Throws if the agent may still be there. Resolves to the
 * processes of the session that are gone.
 */
export async function stopLeftoverAgent(sessionId: string): Promise<LocalResumePrepareRequest['exited']> {
  const exited = [];
  for (const record of readResumeProcesses()) {
    if (record.requestedSessionId !== sessionId && record.confirmedSessionId !== sessionId) continue;
    const { pid, processStartMarker } = record;
    const hasNothingLeft = record.exited || isFromEarlierBoot(record);
    if (!hasNothingLeft && !await stopLeftoversOf(record, await findRunner())) throw new Error(describeLeftoverAgent(record));
    if (hasNothingLeft || record.killed || isGone(pid)) exited.push({ pid, processStartMarker });
  }
  return exited;
}
