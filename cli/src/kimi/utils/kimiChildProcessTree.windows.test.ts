import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { execFileMock } = vi.hoisted(() => ({ execFileMock: vi.fn() }));
// Mirror node's execFile custom promisify shape: promise resolves {stdout, stderr}.
vi.mock('node:child_process', () => ({
    execFile: Object.assign(execFileMock, {
        [Symbol.for('nodejs.util.promisify.custom')]: (
            file: string,
            args: string[],
            options: Record<string, unknown>
        ) =>
            new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
                execFileMock(file, args, options, (error: Error | null, stdout: string, stderr: string) =>
                    error ? reject(error) : resolve({ stdout, stderr })
                );
            }),
    }),
}));

import { createChildSubtreeMatcher } from './kimiChildProcessTree';
import { windowsSystemTool } from '@/utils/windowsSystemTools';

const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;

describe('Windows process snapshot probe', () => {
    beforeEach(() => {
        Object.defineProperty(process, 'platform', { configurable: true, value: 'win32' });
        execFileMock.mockReset();
    });
    afterEach(() => {
        Object.defineProperty(process, 'platform', originalPlatform);
    });

    it('runs the snapshot through the resolved absolute PowerShell path', async () => {
        execFileMock.mockImplementation((_file, _args, _options, callback) => {
            queueMicrotask(() => callback(null, '"200","100"\n"300","200"\n', ''));
            return { kill: vi.fn() };
        });
        const matcher = createChildSubtreeMatcher(100);
        await expect(matcher.matches(300)).resolves.toBe(true);
        await expect(matcher.matches(400)).resolves.toBe(false);
        expect(execFileMock).toHaveBeenCalledTimes(1);
        expect(execFileMock.mock.calls[0]![0]).toBe(windowsSystemTool('powershell'));
    });

    it('resolves false for every lookup when the snapshot probe fails', async () => {
        execFileMock.mockImplementation((_file, _args, _options, callback) => {
            queueMicrotask(() => callback(new Error('snapshot failed'), '', ''));
            return { kill: vi.fn() };
        });
        const matcher = createChildSubtreeMatcher(100);
        await expect(matcher.matches(200)).resolves.toBe(false);
        expect(execFileMock).toHaveBeenCalledTimes(1);
    });

    it('passes the abort signal to the snapshot probe and resolves promptly on abort', async () => {
        let seenSignal: AbortSignal | undefined;
        execFileMock.mockImplementation((_file, _args, options: { signal?: AbortSignal }, callback) => {
            seenSignal = options?.signal;
            // Simulate node execFile: reject when the signal aborts, never resolve otherwise.
            options?.signal?.addEventListener('abort', () => {
                const err = new Error('The operation was aborted');
                (err as Error & { code?: string }).code = 'ABORT_ERR';
                callback(err, '', '');
            }, { once: true });
            return { kill: vi.fn() };
        });
        const controller = new AbortController();
        const matcher = createChildSubtreeMatcher(100, controller.signal);
        const pending = matcher.matches(200);
        await vi.waitFor(() => expect(execFileMock).toHaveBeenCalledTimes(1));
        expect(seenSignal).toBe(controller.signal);
        controller.abort();
        await expect(pending).resolves.toBe(false);
    });

    it('does not start the probe when the signal is already aborted', async () => {
        const controller = new AbortController();
        controller.abort();
        const matcher = createChildSubtreeMatcher(100, controller.signal);
        await expect(matcher.matches(200)).resolves.toBe(false);
        expect(execFileMock).not.toHaveBeenCalled();
    });
});