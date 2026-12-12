import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as processUtils from '@/utils/process';
import { captureDetachedScope, refreshDetachedScope, stopDetachedScope, type DetachedScope } from './detachedScope';

describe.skipIf(process.platform !== 'linux')('runner detached session scope', () => {
    const children: ChildProcess[] = [];
    const scopes: DetachedScope[] = [];
    afterEach(async () => {
        vi.restoreAllMocks();
        for (const child of children.splice(0)) {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }
        for (const scope of scopes.splice(0)) await stopDetachedScope(scope);
    });

    async function startTree(refresh = true) {
        const scopeId = randomUUID();
        const child = spawn(process.execPath, ['-e', `
            const { spawn } = require('node:child_process');
            process.stdout.write('ready\\n');
            process.stdin.once('data', () => {
                const leaf = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', env: process.env });
                process.stdout.write(String(leaf.pid) + '\\n');
                process.stdin.once('data', () => process.exit(0));
            });
        `], { detached: true, stdio: ['pipe', 'pipe', 'ignore'], env: { HAPI_RUNNER_DSH_SCOPE_ID: scopeId } });
        children.push(child);
        await once(child.stdout!, 'data');
        const scope = captureDetachedScope(child.pid!, scopeId)!;
        expect(scope).not.toBeNull();
        scopes.push(scope);
        const spawned = once(child.stdout!, 'data');
        child.stdin!.write('spawn');
        await spawned;
        if (refresh) expect(refreshDetachedScope(scope)).toBe('owned');
        return { child, scope };
    }

    it('reaps owned descendants after leader exit and leaves another detached session alive', async () => {
        const target = await startTree();
        const sibling = await startTree();
        const exited = once(target.child, 'exit');
        target.child.stdin!.end('exit');
        await exited;
        expect(refreshDetachedScope(target.scope)).toBe('owned');
        await expect(stopDetachedScope(target.scope)).resolves.toBe(true);
        expect(refreshDetachedScope(target.scope)).toBe('empty');
        expect(refreshDetachedScope(sibling.scope)).toBe('owned');
        expect(sibling.child.exitCode).toBeNull();
    });

    it('reaps descendants when the leader exits before any descendant sample', async () => {
        const { child, scope } = await startTree(false);
        expect(Object.keys(scope.members)).toEqual([String(child.pid)]);
        const exited = once(child, 'exit');
        child.stdin!.end('exit');
        await exited;
        await expect(stopDetachedScope(scope)).resolves.toBe(true);
        expect(refreshDetachedScope(scope)).toBe('empty');
    });

    it('refuses an unanchored historical SID without a matching inherited identity', async () => {
        const { scope } = await startTree();
        await expect(stopDetachedScope({ ...scope, scopeId: randomUUID(), members: { [scope.pid]: 'reused-generation' } })).resolves.toBe(false);
        expect(refreshDetachedScope(scope)).toBe('owned');
    });

    it('confirms a previous boot ended without signalling a current session', async () => {
        const { scope } = await startTree();
        await expect(stopDetachedScope({ ...scope, bootId: randomUUID() })).resolves.toBe(true);
        expect(refreshDetachedScope(scope)).toBe('owned');
    });

    it('keeps an unreadable current boot unconfirmed', async () => {
        const { scope } = await startTree();
        vi.spyOn(processUtils, 'getSystemBootId').mockReturnValue(null);
        await expect(stopDetachedScope(scope)).resolves.toBe(false);
        expect(refreshDetachedScope(scope)).toBe('unknown');
    });

    it('still requires sampled generations when a persisted scope has no inherited identity', async () => {
        const { scope } = await startTree();
        const legacy = { ...scope, scopeId: undefined };
        expect(refreshDetachedScope(legacy)).toBe('owned');
        await expect(stopDetachedScope({ ...legacy, members: {} })).resolves.toBe(false);
        expect(refreshDetachedScope(scope)).toBe('owned');
    });

    it('stops a live leader and proves its entire native session empty', async () => {
        const { scope } = await startTree();
        await expect(stopDetachedScope(scope)).resolves.toBe(true);
        expect(refreshDetachedScope(scope)).toBe('empty');
    });

    it('refuses to capture this test worker as a detached scope', () => {
        expect(captureDetachedScope(process.pid)).toBeNull();
    });
});
