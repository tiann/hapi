import { readFile } from 'node:fs/promises';
import { hostname as osHostname } from 'node:os';
import { join } from 'node:path';
import { getKimiCodeHome } from './config';

export type KimiSessionLock = {
    pid: number;
    startedAt: number;
};

/**
 * Mirrors kimi-code's cross-process session occupancy lock
 * (kimi-code `packages/agent-core-v2/src/persistence/backends/node-fs/sessionLockService.ts`):
 * the CLI publishes `<KIMI_CODE_HOME>/locks/sessions/<sessionId>.lock` when it
 * creates or opens a session and holds it for the process lifetime. The holder
 * record names the owning process id and the wall-clock time the lock was
 * taken. kimi-code removes the file when its process exits gracefully; a
 * crashed process leaves the file behind with the identity of the dead holder.
 * The lock exists since kimi-code 2.3.0 and is skipped entirely when
 * KIMI_CODE_SESSION_LOCK=false, so a missing file proves nothing on its own.
 */
export function getKimiSessionLockPath(sessionId: string): string {
    return join(getKimiCodeHome(), 'locks', 'sessions', `${sessionId}.lock`);
}

/**
 * Reads the session lock holder for a session, or null when the lock is
 * absent or its record does not name a usable process identity.
 */
export async function readKimiSessionLock(sessionId: string): Promise<KimiSessionLock | null> {
    let raw: string;
    try {
        raw = await readFile(getKimiSessionLockPath(sessionId), 'utf8');
    } catch {
        return null;
    }
    try {
        const parsed = JSON.parse(raw) as { pid?: unknown; startedAt?: unknown; hostname?: unknown };
        if (typeof parsed.pid !== 'number' || !Number.isSafeInteger(parsed.pid) || parsed.pid <= 0) {
            return null;
        }
        if (typeof parsed.startedAt !== 'number' || !Number.isFinite(parsed.startedAt)) {
            return null;
        }
        // kimi-code treats a lock as local only when the holder hostname is
        // empty or names this machine; with a shared KIMI_CODE_HOME, a lock
        // from another host names a pid this machine cannot inspect.
        if (typeof parsed.hostname === 'string' && parsed.hostname.length > 0 && parsed.hostname !== osHostname()) {
            return null;
        }
        return { pid: parsed.pid, startedAt: parsed.startedAt };
    } catch {
        return null;
    }
}