import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { windowsSystemTool } from '@/utils/windowsSystemTools';

const execFileAsync = promisify(execFile);

// Bound for the parent walk; live process chains are far shallower than this.
const MAX_SUBTREE_DEPTH = 32;
const PS_PROBE_TIMEOUT_MS = 2000;
const WINDOWS_SNAPSHOT_TIMEOUT_MS = 8000;
const WINDOWS_SNAPSHOT_MAX_BUFFER = 8 * 1024 * 1024;

export type ChildSubtreeMatcher = {
    /** True when `pid` is the child itself or one of its descendants. */
    matches(pid: number): Promise<boolean>;
};

type WindowsSnapshot = { parents: Map<number, number> | null };

/**
 * Answers whether a process id is the launched child itself or one of its
 * descendants by walking parent links up to the child. One matcher instance
 * covers one discovery scan: lookups are cached for its lifetime, and the
 * Windows process snapshot is taken at most once per instance, keeping the
 * per-poll cost bounded. Missing processes and read failures resolve false —
 * ownership is never assumed from an unreadable process.
 */
export function createChildSubtreeMatcher(childPid: number, signal?: AbortSignal): ChildSubtreeMatcher {
    const parentCache = new Map<number, number | null>();
    const windows: WindowsSnapshot = { parents: null };

    const parentOf = async (pid: number): Promise<number | null> => {
        if (signal?.aborted) return null;
        const cached = parentCache.get(pid);
        if (cached !== undefined) {
            return cached;
        }
        const parent = await readParentPid(pid, windows, signal);
        parentCache.set(pid, parent);
        return parent;
    };

    return {
        async matches(pid: number): Promise<boolean> {
            let current = pid;
            for (let depth = 0; depth <= MAX_SUBTREE_DEPTH; depth++) {
                if (signal?.aborted) return false;
                if (current === childPid) {
                    return true;
                }
                if (current <= 0) {
                    return false;
                }
                const parent = await parentOf(current);
                if (parent === null || parent <= 0 || parent === current) {
                    return false;
                }
                current = parent;
            }
            return false;
        }
    };
}

async function readParentPid(pid: number, windows: WindowsSnapshot, signal?: AbortSignal): Promise<number | null> {
    if (signal?.aborted) return null;
    if (process.platform === 'linux') {
        try {
            const status = await readFile(`/proc/${pid}/status`, 'utf8');
            const match = /^PPid:\s+(\d+)/im.exec(status);
            return match ? Number(match[1]) : null;
        } catch {
            return null;
        }
    }
    if (process.platform === 'win32') {
        if (windows.parents === null) {
            windows.parents = await readWindowsProcessParents(signal);
        }
        return windows.parents.get(pid) ?? null;
    }
    // macOS and the remaining unix systems expose the parent link through ps.
    try {
        const { stdout } = await execFileAsync(
            'ps',
            ['-o', 'ppid=', '-p', String(pid)],
            { timeout: PS_PROBE_TIMEOUT_MS, signal }
        );
        const parsed = Number.parseInt(stdout.trim(), 10);
        return Number.isSafeInteger(parsed) ? parsed : null;
    } catch {
        return null;
    }
}

async function readWindowsProcessParents(signal?: AbortSignal): Promise<Map<number, number>> {
    const parents = new Map<number, number>();
    if (signal?.aborted) return parents;
    try {
        const { stdout } = await execFileAsync(
            windowsSystemTool('powershell'),
            [
                '-NoProfile',
                '-NonInteractive',
                '-Command',
                'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId | ConvertTo-Csv -NoTypeInformation | Select-Object -Skip 1'
            ],
            { timeout: WINDOWS_SNAPSHOT_TIMEOUT_MS, maxBuffer: WINDOWS_SNAPSHOT_MAX_BUFFER, windowsHide: true, signal }
        );
        for (const line of stdout.split(/\r?\n/)) {
            const match = /^"(\d+)","(\d+)"\s*$/.exec(line);
            if (match) {
                parents.set(Number(match[1]), Number(match[2]));
            }
        }
    } catch {
        // An unavailable snapshot proves nothing; every lookup resolves null.
    }
    return parents;
}