import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { chmod, mkdir, readdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { hostname as osHostname, tmpdir } from 'node:os';
import {
    createKimiWireLocator,
    encodeKimiWorkDirKey,
    getKimiStatePath,
    getKimiWirePath,
    type LocatedKimiWire
} from './kimiWireLocator';
import { readKimiSessionLock } from './kimiSessionLock';
import { logger } from '@/ui/logger';

vi.mock('./kimiSessionLock', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./kimiSessionLock')>();
    return {
        ...actual,
        readKimiSessionLock: vi.fn(actual.readKimiSessionLock)
    };
});

vi.mock('node:fs/promises', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:fs/promises')>();
    return {
        ...actual,
        readdir: vi.fn(actual.readdir),
        readFile: vi.fn(actual.readFile),
        stat: vi.fn(actual.stat)
    };
});

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// A process id far above any realistic pid ceiling: it exists on no platform,
// so a lock naming it can never be proven to belong to this process subtree.
const FOREIGN_PID = 2 ** 30;

const LOCATOR_POLL_MS = 50;

// The lock read happens after every stat of a poll; this is the poll's last
// step before it returns.
const WIRE_MEASUREMENTS_PER_POLL = 2;

// Waits until the locator has read the session lock for `count` polls, so
// journal changes made afterwards land between polls rather than during one.
async function waitForLockReads(count: number): Promise<void> {
    await vi.waitFor(
        () => expect(vi.mocked(readKimiSessionLock).mock.calls.length).toBeGreaterThanOrEqual(count),
        { timeout: 5000, interval: 5 }
    );
}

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

    async function seedLock(sessionId: string, pid: number, startedAt: number = Date.now(), hostname: string = osHostname()): Promise<void> {
        const lockDir = join(homeDir, 'locks', 'sessions');
        await mkdir(lockDir, { recursive: true });
        await writeFile(join(lockDir, `${sessionId}.lock`), JSON.stringify({
            version: 1,
            token: `${pid}:00000000-0000-4000-8000-000000000000`,
            pid,
            hostname,
            startedAt,
            clientIdentity: 'kimi_code_cli'
        }));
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
            locator.activate(process.pid);
            // Session dir appears slightly after hapi's launch timestamp, and
            // kimi-code's session lock for it names this launched child.
            await wait(100);
            await seedSession('session_aaa-bbb');
            await seedLock('session_aaa-bbb', process.pid);

            await wait(400);
            expect(located).toHaveLength(1);
            expect(located[0]?.sessionId).toBe('session_aaa-bbb');
            expect(located[0]?.wirePath).toBe(getKimiWirePath(join(homeDir, 'sessions', encodeKimiWorkDirKey(workDir), 'session_aaa-bbb')));
            expect(located[0]?.statePath).toBe(getKimiStatePath(join(homeDir, 'sessions', encodeKimiWorkDirKey(workDir), 'session_aaa-bbb')));
        } finally {
            await locator.cleanup();
        }
    });

    it('targets the resumed session id directly, ignoring creation time', async () => {
        await seedSession('session_old-resume');

        const located: LocatedKimiWire[] = [];
        // The launch timestamp sits in the future to make the session dir
        // count as created before this launch; the lock stamp follows the
        // same simulated clock, as it would when our child opens the session.
        const startupTimestampMs = Date.now() + 60_000;
        await seedLock('session_old-resume', process.pid, startupTimestampMs);
        const locator = createKimiWireLocator({
            cwd: workDir,
            startupTimestampMs,
            resumeSessionId: 'session_old-resume',
            intervalMs: 50,
            onLocated: (result) => located.push(result)
        });

        try {
            await locator.prepare();
            vi.mocked(readKimiSessionLock).mockClear();
            locator.activate(process.pid);
            // The first poll confirms the lock and publishes immediately (no growth gate).
            await vi.waitFor(() => expect(located).toHaveLength(1), { timeout: 3000 });
            const sessionDir = join(homeDir, 'sessions', encodeKimiWorkDirKey(workDir), 'session_old-resume');
            const wirePath = getKimiWirePath(sessionDir);
            const baselineStats = await stat(wirePath);
            expect(located[0]?.sessionId).toBe('session_old-resume');
            expect(located[0]?.wireBaseline).toMatchObject({
                device: baselineStats.dev,
                inode: baselineStats.ino,
                acquisitionStartedAt: startupTimestampMs
            });
            expect(located[0]?.wireBaseline?.offset).toBeGreaterThanOrEqual(0);
        } finally {
            await locator.cleanup();
        }
    });




    it('resolves prepare and cleanup promptly when readdir never settles after abort', async () => {
        const located: LocatedKimiWire[] = [];
        const locator = createKimiWireLocator({
            cwd: workDir,
            startupTimestampMs: Date.now(),
            intervalMs: 50,
            onLocated: (result) => located.push(result)
        });
        const workspaceDir = join(homeDir, 'sessions', encodeKimiWorkDirKey(workDir));
        let enteredReaddir!: () => void;
        const readdirEntered = new Promise<void>((resolve) => { enteredReaddir = resolve; });
        const stuckReaddir = new Promise<never>(() => {});
        vi.mocked(readdir).mockImplementationOnce(async () => {
            enteredReaddir();
            return stuckReaddir;
        });
        const resolveWithin = (promise: Promise<unknown>): Promise<'resolved' | 'timeout'> =>
            Promise.race([promise.then(() => 'resolved' as const), wait(1000).then(() => 'timeout' as const)]);

        const controller = new AbortController();
        const outcome = await Promise.all([
            resolveWithin(locator.prepare(controller.signal)),
            (async () => {
                await readdirEntered;
                controller.abort();
                return resolveWithin(locator.cleanup());
            })()
        ]);

        expect(outcome).toEqual(['resolved', 'resolved']);
        expect(located).toHaveLength(0);
    });

    it('does not snapshot a directory listing that completes after abort', async () => {
        const located: LocatedKimiWire[] = [];
        const locator = createKimiWireLocator({
            cwd: workDir,
            startupTimestampMs: Date.now(),
            intervalMs: 50,
            onLocated: (result) => located.push(result)
        });
        let enteredReaddir!: () => void;
        const readdirEntered = new Promise<void>((resolve) => { enteredReaddir = resolve; });
        let releaseReaddir!: () => void;
        const readdirGate = new Promise<void>((resolve) => { releaseReaddir = resolve; });
        vi.mocked(readdir).mockImplementationOnce(async () => {
            enteredReaddir();
            await readdirGate;
            return [{ name: 'session_before-abort', isDirectory: () => true }] as unknown as Awaited<ReturnType<typeof readdir>>;
        });

        const controller = new AbortController();
        const preparePromise = locator.prepare(controller.signal);
        await readdirEntered;
        controller.abort();
        const prepareOutcome = await Promise.race([preparePromise.then(() => 'resolved' as const), wait(500).then(() => 'timeout' as const)]);
        expect(prepareOutcome).toBe('resolved');

        releaseReaddir();
        await wait(25);
        await seedSession('session_after-abort');
        await seedLock('session_after-abort', process.pid);
        locator.activate(process.pid);
        await wait(250);
        expect(located).toHaveLength(0);
        await locator.cleanup();
    });

    it('removes abort listeners once completed scans settle', async () => {
        const addSpy = vi.spyOn(AbortSignal.prototype, 'addEventListener');
        const removeSpy = vi.spyOn(AbortSignal.prototype, 'removeEventListener');
        try {
            for (let index = 0; index < 3; index++) {
                const located: LocatedKimiWire[] = [];
                const locator = createKimiWireLocator({
                    cwd: workDir,
                    startupTimestampMs: Date.now(),
                    intervalMs: 20,
                    onLocated: (result) => located.push(result)
                });
                await locator.prepare();
                await seedSession(`session_listener-cleanup-${index}`);
                await seedLock(`session_listener-cleanup-${index}`, process.pid);
                locator.activate(process.pid);
                await vi.waitFor(() => expect(located).toHaveLength(1), { timeout: 3000 });
                await locator.cleanup();
            }

            const abortAdds = addSpy.mock.calls.filter(([type]) => type === 'abort');
            const abortRemoves = removeSpy.mock.calls.filter(([type]) => type === 'abort');
            expect(abortAdds.length).toBeGreaterThanOrEqual(3);
            expect(abortRemoves.length).toBe(abortAdds.length);
            expect(abortAdds.every(([, listener]) => abortRemoves.some(([, removed]) => removed === listener))).toBe(true);
        } finally {
            addSpy.mockRestore();
            removeSpy.mockRestore();
        }
    });

    it('logs each poll that skips a resumed journal it could not measure', async () => {
        const sessionDir = await seedSession('session_unmeasured-lock-stat');
        const wirePath = getKimiWirePath(sessionDir);
        const oldLine = JSON.stringify({ type: 'turn.prompt', input: [{ type: 'text', text: 'old turn' }], origin: { kind: 'user' } }) + '\n';
        const ourLine = JSON.stringify({ type: 'turn.prompt', input: [{ type: 'text', text: 'first turn after the lock' }], origin: { kind: 'user' } }) + '\n';
        await writeFile(wirePath, oldLine);
        const startupTimestampMs = Math.round(Date.now() + 60_000);
        await seedLock('session_unmeasured-lock-stat', process.pid, startupTimestampMs);
        const located: LocatedKimiWire[] = [];
        const locator = createKimiWireLocator({
            cwd: workDir,
            startupTimestampMs,
            resumeSessionId: 'session_unmeasured-lock-stat',
            intervalMs: LOCATOR_POLL_MS,
            onLocated: (result) => located.push(result)
        });
        // Only the locator's debug log matters here.
        const debug = vi.spyOn(logger, 'debug').mockImplementation(() => undefined);
        const unmeasuredLogs = () => debug.mock.calls
            .filter((call) => String(call[0]).includes(`Could not measure resumed kimi journal at ${wirePath}`))
            .length;

        try {
            // A journal that still holds the baseline and has not grown is
            // measured again on every poll; every measurement fails.
            await locator.prepare();
            const failure = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
            const statMock: MockInstance = vi.mocked(stat);
            statMock.mockRejectedValue(failure);

            locator.activate(process.pid);
            // The skip is logged on each poll instead of retrying silently.
            await vi.waitFor(() => expect(unmeasuredLogs()).toBeGreaterThanOrEqual(2), { timeout: 3000, interval: 5 });
            expect(located).toHaveLength(0);

            // Retrying continues: once the journal can be measured and holds a
            // new complete record, the resume publishes.
            vi.mocked(stat).mockRestore();
            await writeFile(wirePath, ourLine, { flag: 'a' });
            await vi.waitFor(() => expect(located).toHaveLength(1), { timeout: 3000 });
            expect(located[0]?.wireBaseline?.offset).toBe(Buffer.byteLength(oldLine + ourLine));
            expect(located[0]?.wireBaseline?.acquisitionStartedAt).toBe(startupTimestampMs);
        } finally {
            debug.mockRestore();
            vi.mocked(stat).mockReset();
            await locator.cleanup();
        }
    });

    it('publishes a fresh journal without measuring it after lock confirmation', async () => {
        const located: LocatedKimiWire[] = [];
        const locator = createKimiWireLocator({
            cwd: workDir,
            startupTimestampMs: Date.now(),
            intervalMs: 50,
            onLocated: (result) => located.push(result)
        });

        try {
            await locator.prepare();
            await seedSession('session_fresh-no-baseline');
            await seedLock('session_fresh-no-baseline', process.pid);
            locator.activate(process.pid);
            await vi.waitFor(() => expect(located).toHaveLength(1), { timeout: 3000 });
            // Only the pre-check stat of the journal ran: a fresh session has
            // no resume boundary to measure.
            const wirePath = getKimiWirePath(join(homeDir, 'sessions', encodeKimiWorkDirKey(workDir), 'session_fresh-no-baseline'));
            const wireStats = vi.mocked(stat).mock.calls.filter((call) => String(call[0]) === wirePath);
            expect(wireStats).toHaveLength(1);
            expect(located[0]?.wireBaseline).toBeUndefined();
        } finally {
            await locator.cleanup();
        }
    });

    it('does not scan during cleanup before an interval poll fires', async () => {
        const sessionDir = await seedSession('session_late-resume');
        const wirePath = getKimiWirePath(sessionDir);

        const located: LocatedKimiWire[] = [];
        const locator = createKimiWireLocator({
            cwd: workDir,
            startupTimestampMs: Date.now(),
            resumeSessionId: 'session_late-resume',
            intervalMs: 60_000,
            onLocated: (result) => located.push(result)
        });

        await locator.prepare();
        locator.activate();
        await wait(50);
        expect(located).toHaveLength(0);

        await writeFile(wirePath, JSON.stringify({ type: 'turn.prompt', time: Date.now() }) + '\n', { flag: 'a' });
        await locator.cleanup();

        expect(located).toHaveLength(0);
    });

    it('does not bind an independent journal when activate never runs or cleanup stops before first poll', async () => {
        // Case 1: prepared but never activated (e.g. spawn failed or aborted before spawn).
        const locatedUnactivated: LocatedKimiWire[] = [];
        const unactivated = createKimiWireLocator({
            cwd: workDir,
            startupTimestampMs: Date.now() - 1000,
            intervalMs: 60_000,
            onLocated: (result) => locatedUnactivated.push(result)
        });

        await unactivated.prepare();
        await seedSession('session_independent-process');
        await unactivated.cleanup();
        expect(locatedUnactivated).toHaveLength(0);

        // Case 2: activated (e.g. Windows shell spawned) then stopped before the first poll;
        // cleanup must not scan, and activate must not run a t=0 poll.
        const locatedFailed: LocatedKimiWire[] = [];
        const failed = createKimiWireLocator({
            cwd: workDir,
            startupTimestampMs: Date.now() - 1000,
            intervalMs: 60_000,
            onLocated: (result) => locatedFailed.push(result)
        });

        await failed.prepare();
        await seedSession('session_independent-after-prepare');
        failed.activate();
        await wait(30);
        await failed.cleanup();
        expect(locatedFailed).toHaveLength(0);
    });



    it('publishes a resumed journal when its lock is owned, even before any append', async () => {
        const sessionDir = await seedSession('session_truncated-resume');
        await seedLock('session_truncated-resume', process.pid);
        const wirePath = getKimiWirePath(sessionDir);

        const located: LocatedKimiWire[] = [];
        const locator = createKimiWireLocator({
            cwd: workDir,
            startupTimestampMs: Date.now(),
            resumeSessionId: 'session_truncated-resume',
            intervalMs: 50,
            onLocated: (result) => located.push(result)
        });

        try {
            await locator.prepare();
            locator.activate(process.pid);
            await vi.waitFor(() => expect(located).toHaveLength(1), { timeout: 3000 });
            expect(located[0]?.sessionId).toBe('session_truncated-resume');
            expect(located[0]?.wireBaseline?.acquisitionStartedAt).toBeGreaterThan(0);
        } finally {
            await locator.cleanup();
        }
    });



    it('excludes sessions that already existed when the locator prepared (retry race)', async () => {
        // Simulate an immediate `hapi kimi` retry: the previous launch's
        // session dir already exists and is within the birth-time grace
        // window, but it must not be adopted — the new process has not
        // created its session yet.
        await seedSession('session_previous-launch');

        const located: LocatedKimiWire[] = [];
        const locator = createKimiWireLocator({
            cwd: workDir,
            startupTimestampMs: Date.now() - 1000, // dir birth time is inside the grace window
            intervalMs: 50,
            onLocated: (result) => located.push(result)
        });

        try {
            await locator.prepare();
            locator.activate(process.pid);
            await wait(300);
            expect(located).toHaveLength(0);

            // The session created by the new process is still picked up.
            await seedSession('session_new-launch');
            await seedLock('session_new-launch', process.pid);
            await wait(300);
            expect(located).toHaveLength(1);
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
            locator.activate(process.pid);
            await seedSession('session_one');
            await seedLock('session_one', process.pid);
            await seedSession('session_two');
            await seedLock('session_two', process.pid);
            await wait(300);

            expect(located).toHaveLength(0);
            expect(ambiguous).toHaveLength(1);
            expect(ambiguous[0]?.sort()).toEqual(['session_one', 'session_two']);
        } finally {
            await locator.cleanup();
        }
    });

    it('does not publish a fresh journal whose session lock names another process', async () => {
        const located: LocatedKimiWire[] = [];
        const locator = createKimiWireLocator({
            cwd: workDir,
            startupTimestampMs: Date.now(),
            intervalMs: 50,
            onLocated: (result) => located.push(result)
        });

        try {
            await locator.prepare();
            // A journal that appears after prepare() with a lock held by a
            // process outside this launch's subtree.
            await seedSession('session_foreign-lock');
            await seedLock('session_foreign-lock', FOREIGN_PID);
            locator.activate(process.pid);
            await wait(400);
            expect(located).toHaveLength(0);
        } finally {
            await locator.cleanup();
        }
    });

    it('does not publish a fresh journal whose session lock names another host', async () => {
        const located: LocatedKimiWire[] = [];
        const locator = createKimiWireLocator({
            cwd: workDir,
            startupTimestampMs: Date.now(),
            intervalMs: 50,
            onLocated: (result) => located.push(result)
        });

        try {
            await locator.prepare();
            // The lock names this very pid, but kimi-code wrote it on another
            // machine sharing the same KIMI_CODE_HOME: the pid says nothing
            // about a process this machine can inspect.
            await seedSession('session_foreign-host');
            await seedLock('session_foreign-host', process.pid, Date.now(), 'another-machine');
            locator.activate(process.pid);
            await wait(400);
            expect(located).toHaveLength(0);
        } finally {
            await locator.cleanup();
        }
    });

    it('does not publish a resumed journal held by another process', async () => {
        const sessionDir = await seedSession('session_other-holder');
        await seedLock('session_other-holder', FOREIGN_PID);
        const wirePath = getKimiWirePath(sessionDir);

        const located: LocatedKimiWire[] = [];
        const locator = createKimiWireLocator({
            cwd: workDir,
            startupTimestampMs: Date.now(),
            resumeSessionId: 'session_other-holder',
            intervalMs: 50,
            onLocated: (result) => located.push(result)
        });

        try {
            await locator.prepare();
            locator.activate(process.pid);
            await wait(120);
            expect(located).toHaveLength(0);

            // Another process holds this session and appends to the journal
            // while our launch is polling; our child never opened it.
            await writeFile(wirePath, JSON.stringify({ type: 'turn.prompt', time: Date.now() }) + '\n', { flag: 'a' });
            await wait(300);
            expect(located).toHaveLength(0);
        } finally {
            await locator.cleanup();
        }
    });

    it('does not read a resumed journal across polls when its lock names another holder', async () => {
        const sessionDir = await seedSession('session_foreign-resume-reads');
        await seedLock('session_foreign-resume-reads', FOREIGN_PID);
        const wirePath = getKimiWirePath(sessionDir);
        const readFileMock = vi.mocked(readFile);
        const journalReads = () => readFileMock.mock.calls
            .filter((call) => String(call[0]) === wirePath)
            .length;

        const located: LocatedKimiWire[] = [];
        const locator = createKimiWireLocator({
            cwd: workDir,
            startupTimestampMs: Date.now(),
            resumeSessionId: 'session_foreign-resume-reads',
            intervalMs: 50,
            onLocated: (result) => located.push(result)
        });

        try {
            await locator.prepare();
            // Ignore the baseline capture: only the polls after activation matter.
            readFileMock.mockClear();
            locator.activate(process.pid);
            await wait(120);
            expect(located).toHaveLength(0);
            expect(journalReads()).toBe(0);

            // Another process holds this session and grows the journal while
            // our launch polls. The lock already rules the journal out, so the
            // scan must not read its contents on any later poll either.
            await writeFile(wirePath, JSON.stringify({ type: 'turn.prompt', time: Date.now() }) + '\n', { flag: 'a' });
            await wait(300);
            expect(located).toHaveLength(0);
            expect(journalReads()).toBe(0);
        } finally {
            await locator.cleanup();
        }
    });

    it('keeps polling when a fresh journal has no session lock', async () => {
        const located: LocatedKimiWire[] = [];
        const locator = createKimiWireLocator({
            cwd: workDir,
            startupTimestampMs: Date.now(),
            intervalMs: 50,
            onLocated: (result) => located.push(result)
        });

        try {
            await locator.prepare();
            await seedSession('session_lockless');
            locator.activate(process.pid);
            await wait(400);
            expect(located).toHaveLength(0);
        } finally {
            await locator.cleanup();
        }
    });

    it('does not publish a fresh journal whose session lock predates the launch', async () => {
        const located: LocatedKimiWire[] = [];
        const locator = createKimiWireLocator({
            cwd: workDir,
            startupTimestampMs: Date.now(),
            intervalMs: 50,
            onLocated: (result) => located.push(result)
        });

        try {
            await locator.prepare();
            await seedSession('session_stale-lock');
            // The pid matches this launch, but the lock was stamped long
            // before hapi spawned its child: a lock left behind by an earlier
            // process, possibly with the pid recycled.
            await seedLock('session_stale-lock', process.pid, Date.now() - 60_000);
            locator.activate(process.pid);
            await wait(400);
            expect(located).toHaveLength(0);
        } finally {
            await locator.cleanup();
        }
    });

    it('leaves discovery unset when the launched child pid is unknown', async () => {
        const located: LocatedKimiWire[] = [];
        const locator = createKimiWireLocator({
            cwd: workDir,
            startupTimestampMs: Date.now(),
            intervalMs: 50,
            onLocated: (result) => located.push(result)
        });

        try {
            await locator.prepare();
            await seedSession('session_unknown-child');
            await seedLock('session_unknown-child', process.pid);
            locator.activate();
            await wait(400);
            expect(located).toHaveLength(0);
        } finally {
            await locator.cleanup();
        }
    });

    it('binds its own journal and skips a foreign journal carrying its own lock', async () => {
        const located: LocatedKimiWire[] = [];
        const locator = createKimiWireLocator({
            cwd: workDir,
            startupTimestampMs: Date.now(),
            intervalMs: 50,
            onLocated: (result) => located.push(result)
        });

        try {
            await locator.prepare();
            await seedSession('session_ours');
            await seedLock('session_ours', process.pid);
            await seedSession('session_foreign-neighbor');
            await seedLock('session_foreign-neighbor', FOREIGN_PID);
            locator.activate(process.pid);
            await wait(400);
            expect(located).toHaveLength(1);
            expect(located[0]?.sessionId).toBe('session_ours');
        } finally {
            await locator.cleanup();
        }
    });

    (process.platform === 'win32' ? it.skip : it)('binds a journal whose lock names a real descendant of the launched child', async () => {
        const { spawn } = await import('node:child_process');
        const helper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore' });
        try {
            const located: LocatedKimiWire[] = [];
            const locator = createKimiWireLocator({
                cwd: workDir,
                startupTimestampMs: Date.now(),
                intervalMs: 50,
                onLocated: (result) => located.push(result)
            });

            await locator.prepare();
            await seedSession('session_descendant-lock');
            await seedLock('session_descendant-lock', helper.pid!);
            locator.activate(process.pid);
            await wait(400);
            expect(located).toHaveLength(1);
            expect(located[0]?.sessionId).toBe('session_descendant-lock');
            await locator.cleanup();
        } finally {
            helper.kill();
        }
    });

    (process.platform === 'win32' ? it.skip : it)('skips a journal locked by a real process outside the launched child subtree', async () => {
        const { spawn } = await import('node:child_process');
        const childHelper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore' });
        const otherHelper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { stdio: 'ignore' });
        try {
            const located: LocatedKimiWire[] = [];
            // The "launched child" is one spawned helper; the lock is held by
            // a sibling helper whose ancestry never passes through the child.
            const locator = createKimiWireLocator({
                cwd: workDir,
                startupTimestampMs: Date.now(),
                intervalMs: 50,
                onLocated: (result) => located.push(result)
            });

            await locator.prepare();
            await seedSession('session_sibling-lock');
            await seedLock('session_sibling-lock', otherHelper.pid!);
            locator.activate(childHelper.pid!);
            await wait(400);
            expect(located).toHaveLength(0);
            await locator.cleanup();
        } finally {
            childHelper.kill();
            otherHelper.kill();
        }
    });

    it('reacquisition with a newer startedAt resets the accepted acquisition stamp', async () => {
        const sessionDir = await seedSession('session_reacquire');
        const wirePath = getKimiWirePath(sessionDir);
        const T1 = Date.now() + 60_000;
        const T2 = T1 + 10_000;
        await seedLock('session_reacquire', process.pid, T1);
        const located: LocatedKimiWire[] = [];
        const locator = createKimiWireLocator({
            cwd: workDir,
            startupTimestampMs: T1,
            resumeSessionId: 'session_reacquire',
            intervalMs: 50,
            onLocated: (result) => located.push(result)
        });
        try {
            await locator.prepare();
            locator.activate(process.pid);
            await vi.waitFor(() => expect(located).toHaveLength(1), { timeout: 3000 });
            expect(located[0]?.wireBaseline?.acquisitionStartedAt).toBe(T1);
        } finally {
            await locator.cleanup();
        }
        // A second locator observing a restamped lock should bind the new stamp.
        const located2: LocatedKimiWire[] = [];
        const locator2 = createKimiWireLocator({
            cwd: workDir,
            startupTimestampMs: T1,
            resumeSessionId: 'session_reacquire',
            intervalMs: 50,
            onLocated: (result) => located2.push(result)
        });
        try {
            await seedLock('session_reacquire', process.pid, T2);
            await locator2.prepare();
            locator2.activate(process.pid);
            await vi.waitFor(() => expect(located2).toHaveLength(1), { timeout: 3000 });
            expect(located2[0]?.wireBaseline?.acquisitionStartedAt).toBe(T2);
        } finally {
            await locator2.cleanup();
        }
    });

});
