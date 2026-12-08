import { describe, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import { createChildSubtreeMatcher } from './kimiChildProcessTree';

describe('createChildSubtreeMatcher', () => {
    (process.platform === 'win32' ? it.skip : it)('accepts the child pid itself without probing the platform', async () => {
        const matcher = createChildSubtreeMatcher(process.pid);
        expect(await matcher.matches(process.pid)).toBe(true);
    });

    (process.platform === 'win32' ? it.skip : it)('accepts a real descendant of the child', async () => {
        const helper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore' });
        try {
            const matcher = createChildSubtreeMatcher(process.pid);
            expect(await matcher.matches(helper.pid!)).toBe(true);
        } finally {
            helper.kill();
        }
    });

    (process.platform === 'win32' ? it.skip : it)('rejects an ancestor of the child', async () => {
        // The parent of this process is above the child, never inside its subtree.
        if (process.ppid === undefined || process.ppid <= 0) {
            return;
        }
        const matcher = createChildSubtreeMatcher(process.pid);
        expect(await matcher.matches(process.ppid)).toBe(false);
    });

    (process.platform === 'win32' ? it.skip : it)('rejects a process id that exists nowhere', async () => {
        const matcher = createChildSubtreeMatcher(process.pid);
        expect(await matcher.matches(2 ** 30)).toBe(false);
    });

    (process.platform === 'win32' ? it.skip : it)('rejects a sibling subtree when walking from another helper', async () => {
        const childHelper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore' });
        const otherHelper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore' });
        try {
            const matcher = createChildSubtreeMatcher(childHelper.pid!);
            expect(await matcher.matches(otherHelper.pid!)).toBe(false);
            expect(await matcher.matches(childHelper.pid!)).toBe(true);
        } finally {
            childHelper.kill();
            otherHelper.kill();
        }
    });
});