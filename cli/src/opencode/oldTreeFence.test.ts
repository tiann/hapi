import * as fs from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { expect, it, vi } from 'vitest';

vi.mock('node:fs', { spy: true });
import { canEnumerateProcChildren, captureServeProcesses, createServeFence, waitForServeExit } from './oldTreeFence';

it.skipIf(process.platform !== 'linux')('enables recovery only when proc child lists are readable', () => {
    const read = vi.spyOn(fs, 'readFileSync').mockReturnValueOnce('');
    try {
        expect(canEnumerateProcChildren()).toBe(true);
        for (const code of ['ENOENT', 'EACCES']) {
            read.mockImplementationOnce(() => { throw Object.assign(new Error(code), { code }); });
            expect(canEnumerateProcChildren()).toBe(false);
        }
        expect(read).toHaveBeenCalledWith(`/proc/self/task/${process.pid}/children`, 'utf8');
    } finally {
        read.mockRestore();
    }
});

it('refuses an unsupported platform or an incomplete capture', async () => {
    expect(captureServeProcesses(process.pid, 'win32')).toBeNull();
    expect(captureServeProcesses(process.pid, 'darwin')).toBeNull();
    await expect(waitForServeExit(null)).resolves.toBe(false);
    await expect(waitForServeExit([])).resolves.toBe(false);
});

it('keeps every observed writer generation and refuses an ambiguous observation', async () => {
    const late = [{ pid: 11, startMarker: 'b' }];
    const snapshots = [[{ pid: 10, startMarker: 'a' }], late, late];
    const checked: string[] = [];
    const fence = createServeFence(() => snapshots.shift()!, async servers => {
        checked.push(...servers.map(server => server.startMarker));
        return !servers.some(server => server.startMarker === 'b');
    });
    fence.refresh();
    fence.refresh();
    expect(await fence.verify()).toBe(false);
    expect(checked).toEqual(['a', 'b']);

    const one = [{ pid: 1, startMarker: 'a' }];
    const ambiguous = [one, [], one];
    const fenced = createServeFence(() => ambiguous.shift()!, async () => true);
    fenced.refresh();
    fenced.refresh();
    expect(fenced.complete).toBe(false);
    expect(await fenced.verify()).toBe(false);
});

it.skipIf(!canEnumerateProcChildren())('captures the serve --stdio child and proves its exit', async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', 'serve', '--stdio']);
    const exited = once(child, 'exit');
    try {
        const entries = captureServeProcesses(process.pid);
        expect(entries?.map(row => row.pid)).toEqual([child.pid]);
        expect(await waitForServeExit(entries, 50)).toBe(false);
        expect(await waitForServeExit(entries!.map(row => ({ ...row, startMarker: 'previous' })), 200)).toBe(true);
        child.kill();
        await exited;
        expect(await waitForServeExit(entries)).toBe(true);
    } finally {
        child.kill();
        await exited;
    }
});
