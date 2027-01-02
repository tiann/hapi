import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    createKimiWireLocator,
    encodeKimiWorkDirKey,
    getKimiStatePath,
    getKimiWirePath,
    type LocatedKimiWire
} from './kimiWireLocator';

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// A scan that meets a marker of another pid lists the process tree synchronously, which can
// take longer than several poll intervals on a busy machine. So wait for the callback itself.
const waitForScan = (assertion: () => void) => vi.waitFor(assertion, { timeout: 4_000, interval: 20 });

describe('encodeKimiWorkDirKey', () => {
    it('matches the kimi-code workspace id scheme', () => {
        // wd_<slug>_<sha256(normalizedWorkDir).slice(0,12)>
        expect(encodeKimiWorkDirKey('/Users/weishu/dev/github/hapi')).toBe('wd_hapi_dd2c162dd303');
        expect(encodeKimiWorkDirKey('/tmp')).toMatch(/^wd_tmp_[0-9a-f]{12}$/);
        expect(encodeKimiWorkDirKey('/home/user/My Project!')).toMatch(/^wd_my-project_[0-9a-f]{12}$/);
    });
});

describe('kimiWireLocator', () => {
    let homeDir: string;
    let workDir: string;
    let previousHome: string | undefined;

    beforeEach(async () => {
        previousHome = process.env.KIMI_CODE_HOME;
        homeDir = join(tmpdir(), `kimi-home-${Date.now()}-${Math.random().toString(36).slice(2)}`);
        workDir = join(tmpdir(), `kimi-wd-${Date.now()}-${Math.random().toString(36).slice(2)}`);
        await mkdir(homeDir, { recursive: true });
        await mkdir(workDir, { recursive: true });
        process.env.KIMI_CODE_HOME = homeDir;
    });

    afterEach(async () => {
        if (previousHome === undefined) {
            delete process.env.KIMI_CODE_HOME;
        } else {
            process.env.KIMI_CODE_HOME = previousHome;
        }
        for (const dir of [homeDir, workDir]) {
            if (existsSync(dir)) {
                await rm(dir, { recursive: true, force: true });
            }
        }
    });

    async function seedSession(sessionId: string): Promise<string> {
        const sessionDir = join(homeDir, 'sessions', encodeKimiWorkDirKey(workDir), sessionId);
        await mkdir(join(sessionDir, 'agents', 'main'), { recursive: true });
        await writeFile(join(sessionDir, 'state.json'), JSON.stringify({ workDir }));
        await writeFile(getKimiWirePath(sessionDir), JSON.stringify({ type: 'metadata', protocol_version: '1.4', created_at: Date.now() }) + '\n');
        return sessionDir;
    }

    async function writePresence(sessionDir: string, pid: number, startedAt = Date.now(), host = hostname()): Promise<void> {
        await mkdir(join(sessionDir, 'presence'), { recursive: true });
        await writeFile(
            join(sessionDir, 'presence', `${pid}-marker.json`),
            JSON.stringify({ version: 1, pid, hostname: host, startedAt })
        );
    }

    async function writeLock(sessionId: string, pid: number, startedAt = Date.now(), host = hostname()): Promise<void> {
        await mkdir(join(homeDir, 'locks', 'sessions'), { recursive: true });
        await writeFile(
            join(homeDir, 'locks', 'sessions', `${sessionId}.lock`),
            JSON.stringify({ version: 1, token: `${pid}:t`, pid, hostname: host, startedAt })
        );
    }

    it('locates a freshly created session and resolves its wire path', async () => {
        const located: LocatedKimiWire[] = [];
        const locator = createKimiWireLocator({
            cwd: workDir,
            startupTimestampMs: Date.now(),
            intervalMs: 50,
            onLocated: (result) => located.push(result)
        });

        try {
            await locator.prepare();
            locator.start(process.pid);
            await wait(100);
            const sessionDir = await seedSession('session_aaa-bbb');
            await writePresence(sessionDir, process.pid);

            await waitForScan(() => expect(located).toHaveLength(1));
            expect(located[0]?.sessionId).toBe('session_aaa-bbb');
            expect(located[0]?.wirePath).toBe(getKimiWirePath(join(homeDir, 'sessions', encodeKimiWorkDirKey(workDir), 'session_aaa-bbb')));
            expect(located[0]?.statePath).toBe(getKimiStatePath(join(homeDir, 'sessions', encodeKimiWorkDirKey(workDir), 'session_aaa-bbb')));
        } finally {
            await locator.cleanup();
        }
    });

    it('targets the resumed session id directly, ignoring creation time', async () => {
        const sessionDir = await seedSession('session_old-resume');
        const launchTime = Date.now() + 60_000;
        await writePresence(sessionDir, process.pid, launchTime);

        const located: LocatedKimiWire[] = [];
        const locator = createKimiWireLocator({
            cwd: workDir,
            startupTimestampMs: launchTime,
            resumeSessionId: 'session_old-resume',
            intervalMs: 50,
            onLocated: (result) => located.push(result)
        });

        try {
            await locator.prepare();
            locator.start(process.pid);
            await waitForScan(() => expect(located).toHaveLength(1));
            expect(located[0]?.sessionId).toBe('session_old-resume');
        } finally {
            await locator.cleanup();
        }
    });

    it('excludes sessions that already existed when the locator started (retry race)', async () => {
        const prevDir = await seedSession('session_previous-launch');
        await writePresence(prevDir, process.pid);

        const located: LocatedKimiWire[] = [];
        const locator = createKimiWireLocator({
            cwd: workDir,
            startupTimestampMs: Date.now() - 1000,
            intervalMs: 50,
            onLocated: (result) => located.push(result)
        });

        try {
            await locator.prepare();
            locator.start(process.pid);
            await wait(200);
            expect(located).toHaveLength(0);

            const newDir = await seedSession('session_new-launch');
            await writePresence(newDir, process.pid);
            await waitForScan(() => expect(located).toHaveLength(1));
            expect(located[0]?.sessionId).toBe('session_new-launch');
        } finally {
            await locator.cleanup();
        }
    });

    it('refuses to attach when multiple fresh sessions appear', async () => {
        const ambiguous: string[][] = [];
        const located: LocatedKimiWire[] = [];
        const locator = createKimiWireLocator({
            cwd: workDir,
            startupTimestampMs: Date.now(),
            intervalMs: 50,
            onLocated: (result) => located.push(result),
            onAmbiguous: (ids) => ambiguous.push(ids)
        });

        try {
            await locator.prepare();
            const oneDir = await seedSession('session_one');
            const twoDir = await seedSession('session_two');
            await writePresence(oneDir, process.pid);
            await writePresence(twoDir, process.pid);
            // Start only now: a scan between the two markers would see a single candidate.
            locator.start(process.pid);

            await waitForScan(() => expect(ambiguous).toHaveLength(1));
            expect(located).toHaveLength(0);
            expect(ambiguous[0]?.sort()).toEqual(['session_one', 'session_two']);
        } finally {
            await locator.cleanup();
        }
    });

    it('rejects unowned or foreign-host journals and binds once child presence appears', async () => {
        const startedAt = Date.now();
        const childPid = process.pid;
        const foreignPid = childPid + 99_999;

        const locatedFresh: LocatedKimiWire[] = [];
        const freshLocator = createKimiWireLocator({
            cwd: workDir,
            startupTimestampMs: startedAt,
            intervalMs: 30,
            onLocated: (result) => locatedFresh.push(result)
        });
        try {
            await freshLocator.prepare();
            freshLocator.start(childPid);

            const foreignDir = await seedSession('session_foreign');
            await writePresence(foreignDir, foreignPid, startedAt);
            await writeLock('session_foreign', foreignPid, startedAt);
            await wait(100);
            expect(locatedFresh).toHaveLength(0);

            const remoteHostDir = await seedSession('session_other_host');
            await writePresence(remoteHostDir, childPid, startedAt, 'other-host.invalid');
            await wait(100);
            expect(locatedFresh).toHaveLength(0);

            const ownDir = await seedSession('session_owned_presence');
            await writePresence(ownDir, childPid, startedAt);
            await waitForScan(() => expect(locatedFresh.map((r) => r.sessionId)).toEqual(['session_owned_presence']));
        } finally {
            await freshLocator.cleanup();
        }
    });

    it('binds a resumed session only once the child holds its lock', async () => {
        const startedAt = Date.now();
        const childPid = process.pid;
        const foreignPid = childPid + 99_999;

        // The child also owns another session, which a resume must not attach to.
        await writePresence(await seedSession('session_other_owned'), childPid, startedAt);
        const resumedDir = await seedSession('session_owned_lock');
        const locatedResumed: LocatedKimiWire[] = [];
        const resumeLocator = createKimiWireLocator({
            cwd: workDir,
            startupTimestampMs: startedAt,
            resumeSessionId: 'session_owned_lock',
            intervalMs: 30,
            onLocated: (result) => locatedResumed.push(result)
        });
        try {
            await resumeLocator.prepare();
            resumeLocator.start(childPid);
            await writePresence(resumedDir, foreignPid, startedAt);
            await wait(120);
            expect(locatedResumed).toHaveLength(0);

            await writeLock('session_owned_lock', childPid, startedAt);
            await waitForScan(() => expect(locatedResumed.map((r) => r.sessionId)).toEqual(['session_owned_lock']));
        } finally {
            await resumeLocator.cleanup();
        }
    });
});
