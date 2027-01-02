import * as fs from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as processUtils from '@/utils/process';
import { captureDetachedScope, refreshDetachedScope, stopDetachedScope, type DetachedScope } from './detachedScope';

vi.mock('node:fs', async importOriginal => {
    const actual = await importOriginal<typeof import('node:fs')>();
    return { ...actual, readdirSync: vi.fn(actual.readdirSync), readFileSync: vi.fn(actual.readFileSync), statSync: vi.fn(actual.statSync) };
});

describe.skipIf(process.platform !== 'linux')('runner detached session scope', () => {
    beforeEach(async () => {
        const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
        vi.mocked(fs.readdirSync).mockImplementation(actual.readdirSync);
        vi.mocked(fs.readFileSync).mockImplementation(actual.readFileSync);
        vi.mocked(fs.statSync).mockImplementation(actual.statSync);
    });
    const children: ChildProcess[] = [];
    const scopes: DetachedScope[] = [];
    afterEach(async () => {
        vi.restoreAllMocks();
        vi.resetAllMocks();
        const actual = await vi.importActual<typeof import('node:fs')>('node:fs');
        vi.mocked(fs.readdirSync).mockImplementation(actual.readdirSync);
        vi.mocked(fs.readFileSync).mockImplementation(actual.readFileSync);
        vi.mocked(fs.statSync).mockImplementation(actual.statSync);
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

    function mockScan() {
        const bootId = randomUUID();
        vi.spyOn(processUtils, 'getSystemBootId').mockReturnValue(bootId);
        const scope = { pid: 700, bootId, scopeId: randomUUID(), members: { '700': '1' } };
        const stat = (sid: number, marker: string) => `701 (worker) S 1 1 ${sid} ` + Array(15).fill('0').join(' ') + ` ${marker}`;
        return { scope, stat };
    }

    it('retries an unstable empty scan and finds a newly forked descendant', () => {
        const { scope, stat } = mockScan();
        vi.spyOn(fs, 'readdirSync').mockReturnValueOnce(['700'] as never).mockReturnValue(['701'] as never);
        vi.spyOn(fs, 'readFileSync').mockImplementation((path) => {
            if (String(path) === '/proc/700/stat') throw Object.assign(new Error(), { code: 'ENOENT' });
            if (String(path).endsWith('/environ')) return `HAPI_RUNNER_DSH_SCOPE_ID=${scope.scopeId}`;
            return stat(700, '2');
        });
        expect(refreshDetachedScope(scope)).toBe('owned');
    });

    it('rescans a newly zombie parent before confirming its scope empty', () => {
        const { scope, stat } = mockScan();
        vi.spyOn(fs, 'readdirSync').mockReturnValueOnce(['700'] as never).mockReturnValue(['700', '701'] as never);
        vi.spyOn(fs, 'readFileSync').mockImplementation(path => {
            if (String(path) === '/proc/700/stat') return stat(700, '1').replace(' S ', ' Z ');
            if (String(path).endsWith('/environ')) return `HAPI_RUNNER_DSH_SCOPE_ID=${scope.scopeId}`;
            return stat(700, '2');
        });
        expect(refreshDetachedScope(scope)).toBe('owned');
    });

    it.each(['Z', 'X'])('keeps a %s leader with surviving threads live', state => {
        const { scope, stat } = mockScan();
        vi.spyOn(fs, 'readdirSync').mockReturnValue(['700'] as never);
        const fields = stat(700, '1').replace(' S ', ` ${state} `).split(' ');
        fields[19] = '2';
        vi.spyOn(fs, 'readFileSync').mockReturnValue(fields.join(' '));
        expect(refreshDetachedScope(scope)).toBe('owned');
    });

    it('confirms a stable zombie-only scope after two matching samples', () => {
        const { scope, stat } = mockScan();
        const scan = vi.spyOn(fs, 'readdirSync').mockReturnValue(['700'] as never);
        vi.spyOn(fs, 'readFileSync').mockImplementation(path => String(path) === '/proc/self/mounts'
            ? 'proc /proc proc rw 0 0' : stat(700, '1').replace(' S ', ' Z '));
        expect(refreshDetachedScope(scope)).toBe('empty');
        expect(scan).toHaveBeenCalledTimes(2);
    });

    it('keeps changing zombie generations unconfirmed within the scan budget', () => {
        const { scope, stat } = mockScan();
        const scan = vi.spyOn(fs, 'readdirSync').mockReturnValue(['700'] as never);
        let generation = 0;
        vi.spyOn(fs, 'readFileSync').mockImplementation(() => stat(700, String(++generation)).replace(' S ', ' Z '));
        expect(refreshDetachedScope(scope)).toBe('unknown');
        expect(scan).toHaveBeenCalledTimes(3);
    });

    it('resets zombie confirmation when a process vanishes between samples', () => {
        const { scope, stat } = mockScan();
        vi.spyOn(fs, 'readdirSync').mockReturnValue(['700'] as never);
        const zombie = stat(700, '1').replace(' S ', ' Z ');
        vi.spyOn(fs, 'readFileSync').mockReturnValueOnce(zombie).mockImplementationOnce(() => {
            throw Object.assign(new Error(), { code: 'ENOENT' });
        }).mockReturnValue(zombie);
        expect(refreshDetachedScope(scope)).toBe('unknown');
    });

    it('keeps continuously unstable scans unconfirmed with bounded retries', () => {
        const { scope } = mockScan();
        const scan = vi.spyOn(fs, 'readdirSync').mockReturnValue(['700'] as never);
        vi.spyOn(fs, 'readFileSync').mockImplementation(() => { throw Object.assign(new Error(), { code: 'ENOENT' }); });
        expect(refreshDetachedScope(scope)).toBe('unknown');
        expect(scan.mock.calls.length).toBeLessThanOrEqual(3);
    });

    it.each([false, true])('keeps denied stat unconfirmed regardless of directory owner (same UID: %s)', sameUid => {
        const { scope } = mockScan();
        vi.spyOn(fs, 'readdirSync').mockReturnValue(['900'] as never);
        vi.spyOn(fs, 'readFileSync').mockImplementation(() => { throw Object.assign(new Error(), { code: 'EACCES' }); });
        vi.spyOn(fs, 'statSync').mockReturnValue({ uid: process.getuid!() + (sameUid ? 0 : 1) } as never);
        expect(refreshDetachedScope(scope)).toBe('unknown');
    });

    it.each([['700', 'unknown'], ['800', 'empty']])('checks NSsid %s when stat is denied', (sid, result) => {
        const { scope } = mockScan();
        vi.spyOn(fs, 'readdirSync').mockReturnValue(['900'] as never);
        vi.spyOn(fs, 'readFileSync').mockImplementation(path => {
            if (String(path) === '/proc/self/mounts') return 'proc /proc proc rw 0 0';
            if (String(path).endsWith('/status')) return `NSsid:\t${sid}\t1\n`;
            throw Object.assign(new Error(), { code: 'EACCES' });
        });
        expect(refreshDetachedScope(scope)).toBe(result);
    });

    it('does not discard a retained member whose stat is denied even after UID changes', () => {
        const { scope } = mockScan();
        vi.spyOn(fs, 'readdirSync').mockReturnValue(['700'] as never);
        vi.spyOn(fs, 'readFileSync').mockImplementation(() => { throw Object.assign(new Error(), { code: 'EACCES' }); });
        vi.spyOn(fs, 'statSync').mockReturnValue({ uid: process.getuid!() + 1 } as never);
        expect(refreshDetachedScope(scope)).toBe('unknown');
    });

    it.each(['2', 'invisible', 'ptraceable'])('cannot confirm an omitted live descendant with hidepid=%s', async mode => {
        const { scope } = await startTree(false);
        vi.spyOn(processUtils, 'getSystemBootId').mockReturnValue(scope.bootId);
        vi.spyOn(fs, 'readdirSync').mockReturnValue([] as never);
        vi.spyOn(fs, 'readFileSync').mockReturnValue(`proc /proc proc rw,hidepid=${mode} 0 0`);
        expect(refreshDetachedScope(scope)).toBe('unknown');
        await expect(stopDetachedScope(scope)).resolves.toBe(false);
    });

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
        const incomplete = { ...scope, members: {} };
        expect(refreshDetachedScope(incomplete)).toBe('owned');
        await expect(stopDetachedScope(incomplete)).resolves.toBe(true);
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
