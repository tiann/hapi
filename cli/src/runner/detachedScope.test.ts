import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { afterEach, describe, expect, it } from 'vitest';
import { captureDetachedScope, refreshDetachedScope, stopDetachedScope, type DetachedScope } from './detachedScope';

describe.skipIf(process.platform !== 'linux')('runner detached session scope', () => {
    const children: ChildProcess[] = [];
    const scopes: DetachedScope[] = [];
    afterEach(async () => {
        for (const child of children.splice(0)) {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        }
        for (const scope of scopes.splice(0)) await stopDetachedScope(scope);
    });

    async function startTree() {
        const child = spawn(process.execPath, ['-e', `
            const { spawn } = require('node:child_process');
            const leaf = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', env: {} });
            process.stdout.write(String(leaf.pid) + '\\n');
            process.stdin.once('data', () => process.exit(0));
        `], { detached: true, stdio: ['pipe', 'pipe', 'ignore'], env: {} });
        children.push(child);
        await once(child.stdout!, 'data');
        const scope = captureDetachedScope(child.pid!)!;
        expect(scope).not.toBeNull();
        expect(refreshDetachedScope(scope)).toBe('owned');
        scopes.push(scope);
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

    it('refuses an unanchored historical SID and an unknown boot without signalling members', async () => {
        const { scope } = await startTree();
        await expect(stopDetachedScope({ ...scope, members: { [scope.pid]: 'reused-generation' } })).resolves.toBe(false);
        await expect(stopDetachedScope({ ...scope, bootId: 'different-boot' })).resolves.toBe(false);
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
