import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { hostname as osHostname, tmpdir } from 'node:os';
import { getKimiSessionLockPath, readKimiSessionLock } from './kimiSessionLock';

describe('readKimiSessionLock', () => {
    let homeDir: string;
    let previousHome: string | undefined;

    beforeEach(async () => {
        previousHome = process.env.KIMI_CODE_HOME;
        homeDir = join(tmpdir(), `kimi-lock-home-${Date.now()}-${Math.random().toString(36).slice(2)}`);
        await mkdir(join(homeDir, 'locks', 'sessions'), { recursive: true });
        process.env.KIMI_CODE_HOME = homeDir;
    });

    afterEach(async () => {
        if (previousHome === undefined) {
            delete process.env.KIMI_CODE_HOME;
        } else {
            process.env.KIMI_CODE_HOME = previousHome;
        }
        if (existsSync(homeDir)) {
            await rm(homeDir, { recursive: true, force: true });
        }
    });

    async function writeLock(sessionId: string, content: string): Promise<void> {
        await writeFile(getKimiSessionLockPath(sessionId), content);
    }

    it('resolves the lock path under the kimi-code home', () => {
        expect(getKimiSessionLockPath('session_abc')).toBe(join(homeDir, 'locks', 'sessions', 'session_abc.lock'));
    });

    it('reads the holder pid and stamp from a kimi-code lock record', async () => {
        await writeLock('session_ok', JSON.stringify({
            version: 1,
            token: '4242:00000000-0000-4000-8000-000000000000',
            pid: 4242,
            hostname: osHostname(),
            startedAt: 1700000000000,
            clientIdentity: 'kimi_code_cli'
        }));
        expect(await readKimiSessionLock('session_ok')).toEqual({ pid: 4242, startedAt: 1700000000000, token: '4242:00000000-0000-4000-8000-000000000000' });
    });

    it('treats an empty holder hostname as local, like kimi-code does', async () => {
        await writeLock('session_no-host', JSON.stringify({ pid: 4242, hostname: '', startedAt: 1700000000000 }));
        expect(await readKimiSessionLock('session_no-host')).toEqual({ pid: 4242, startedAt: 1700000000000 });
    });

    it('rejects a lock whose holder ran on another host', async () => {
        await writeLock('session_remote-host', JSON.stringify({ pid: 4242, hostname: 'another-machine', startedAt: 1700000000000 }));
        expect(await readKimiSessionLock('session_remote-host')).toBeNull();
    });

    it('returns null when the lock file is absent', async () => {
        expect(await readKimiSessionLock('session_missing')).toBeNull();
    });

    it('returns null for a malformed lock record', async () => {
        await writeLock('session_broken', 'not json');
        expect(await readKimiSessionLock('session_broken')).toBeNull();
    });

    it('returns null when the holder record lacks a usable identity', async () => {
        await writeLock('session_no-pid', JSON.stringify({ startedAt: 1 }));
        expect(await readKimiSessionLock('session_no-pid')).toBeNull();

        await writeLock('session_no-stamp', JSON.stringify({ pid: 7 }));
        expect(await readKimiSessionLock('session_no-stamp')).toBeNull();

        await writeLock('session_bad-pid', JSON.stringify({ pid: 0, startedAt: 1 }));
        expect(await readKimiSessionLock('session_bad-pid')).toBeNull();
    });
});