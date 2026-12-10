import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import { chmod, mkdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { hostname as osHostname, tmpdir } from 'node:os';
import {
    createKimiWireLocator,
    encodeKimiWorkDirKey,
    getKimiStatePath,
    getKimiWirePath,
    type LocatedKimiWire
} from './kimiWireLocator';
import { hashKimiWirePrefix } from './kimiWireFingerprint';
import { readKimiSessionLock } from './kimiSessionLock';
import { logger } from '@/ui/logger';

vi.mock('./kimiWireFingerprint', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./kimiWireFingerprint')>();
    return {
        ...actual,
        hashKimiWirePrefix: vi.fn(actual.hashKimiWirePrefix)
    };
});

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
            // The first poll confirms the lock before the TUI has written.
            await waitForLockReads(1);
            expect(located).toHaveLength(0);

            // The TUI writes to the journal when it actually opens the session.
            const sessionDir = join(homeDir, 'sessions', encodeKimiWorkDirKey(workDir), 'session_old-resume');
            const wirePath = getKimiWirePath(sessionDir);
            const baselineContent = await readFile(wirePath);
            const baselineStats = await stat(wirePath);
            await writeFile(wirePath, JSON.stringify({ type: 'turn.prompt', time: Date.now() }) + '\n', { flag: 'a' });
            await vi.waitFor(() => expect(located).toHaveLength(1), { timeout: 3000 });
            expect(located[0]?.sessionId).toBe('session_old-resume');
            expect(located[0]?.wireBaseline).toEqual({
                device: baselineStats.dev,
                inode: baselineStats.ino,
                offset: baselineStats.size,
                prefixHash: createHash('sha256').update(baselineContent).digest('hex'),
                // The boundary was recorded before the TUI wrote: the record
                // written afterwards is mirrored rather than skipped.
                lockedSize: baselineStats.size
            });
        } finally {
            await locator.cleanup();
        }
    });

    it('resumes at the boundary measured at lock confirmation, so an append made during the lock read is not mirrored', async () => {
        const sessionDir = await seedSession('session_delayed-lock');
        const wirePath = getKimiWirePath(sessionDir);
        const oldLine = JSON.stringify({ type: 'turn.prompt', input: [{ type: 'text', text: 'old turn' }], origin: { kind: 'user' } }) + '\n';
        const holdingLine = JSON.stringify({ type: 'turn.prompt', input: [{ type: 'text', text: 'previous holder turn' }], origin: { kind: 'user' } }) + '\n';
        const foreignLine = JSON.stringify({ type: 'turn.prompt', input: [{ type: 'text', text: 'foreign during lock read' }], origin: { kind: 'user' } }) + '\n';
        const ourLine = JSON.stringify({ type: 'turn.prompt', input: [{ type: 'text', text: 'our first turn' }], origin: { kind: 'user' } }) + '\n';
        await writeFile(wirePath, oldLine);

        // The launch clock sits in the future so the lock it is about to read
        // is stamped after it; the journal baseline is what prepare() captures.
        const startupTimestampMs = Math.round(Date.now() + 60_000);

        const located: LocatedKimiWire[] = [];
        const locator = createKimiWireLocator({
            cwd: workDir,
            startupTimestampMs,
            resumeSessionId: 'session_delayed-lock',
            intervalMs: LOCATOR_POLL_MS,
            onLocated: (result) => located.push(result)
        });

        try {
            await locator.prepare();
            const baselineStats = await stat(wirePath);

            // Hold the next lock read in flight until the test releases it, so
            // an append deterministically lands after the poll's pre-check
            // stat and before lock confirmation.
            const read = readKimiSessionLock;
            let releaseLockRead!: () => void;
            let lockReadStarted!: () => void;
            const lockReadInFlight = new Promise<void>((resolveStarted) => { lockReadStarted = resolveStarted; });
            const released = new Promise<void>((resolveReleased) => { releaseLockRead = resolveReleased; });
            vi.mocked(readKimiSessionLock).mockImplementationOnce(async () => {
                lockReadStarted();
                await released;
                return read('session_delayed-lock');
            });

            // The previous holder writes before the poll's stat; then the poll
            // stats, and blocks in the lock read.
            await writeFile(wirePath, holdingLine, { flag: 'a' });
            locator.activate(process.pid);
            await lockReadInFlight;

            // While the poll's lock read is in flight the previous holder
            // appends once more, the launched child claims the lock, and it
            // writes its own first record after the claim.
            await writeFile(wirePath, foreignLine, { flag: 'a' });
            await seedLock('session_delayed-lock', process.pid, startupTimestampMs);
            await writeFile(wirePath, ourLine, { flag: 'a' });
            const lockConfirmedStats = await stat(wirePath);
            releaseLockRead();

            await vi.waitFor(() => expect(located).toHaveLength(1), { timeout: 3000 });
            expect(located[0]?.wireBaseline).toMatchObject({
                offset: baselineStats.size,
                lockedSize: lockConfirmedStats.size
            });
            // A size measured before the lock read would let the scanner
            // resume inside the foreign record and mirror it.
            expect(located[0]?.wireBaseline?.lockedSize).toBeGreaterThan(Buffer.byteLength(oldLine + holdingLine));
        } finally {
            await locator.cleanup();
        }
    });

    it('keeps the first lock-confirmed boundary when the journal grows between settled polls', async () => {
        const sessionDir = await seedSession('session_settled-resume');
        const wirePath = getKimiWirePath(sessionDir);
        const oldLine = JSON.stringify({ type: 'turn.prompt', input: [{ type: 'text', text: 'old turn' }], origin: { kind: 'user' } }) + '\n';
        const ourLine = JSON.stringify({ type: 'turn.prompt', input: [{ type: 'text', text: 'first turn after the lock' }], origin: { kind: 'user' } }) + '\n';
        await writeFile(wirePath, oldLine);
        const startupTimestampMs = Math.round(Date.now() + 60_000);
        await seedLock('session_settled-resume', process.pid, startupTimestampMs);
        const baselineStats = await stat(wirePath);

        const located: LocatedKimiWire[] = [];
        const locator = createKimiWireLocator({
            cwd: workDir,
            startupTimestampMs,
            resumeSessionId: 'session_settled-resume',
            intervalMs: LOCATOR_POLL_MS,
            onLocated: (result) => located.push(result)
        });

        try {
            await locator.prepare();
            vi.mocked(readKimiSessionLock).mockClear();
            vi.mocked(stat).mockClear();
            locator.activate(process.pid);

            // Wait until the first poll has confirmed the lock with nothing
            // appended and settled: its last stat ran before the lock was read
            // and the poll finishes within the next poll interval.
            await waitForLockReads(1);
            await vi.waitFor(
                () => expect(vi.mocked(stat).mock.calls.length).toBeGreaterThanOrEqual(WIRE_MEASUREMENTS_PER_POLL),
                { timeout: 3000, interval: 5 }
            );
            await new Promise<void>((resolve) => setImmediate(resolve));
            vi.mocked(stat).mockClear();
            expect(located).toHaveLength(0);

            // The launched child appends between that confirmation and the next
            // poll.
            await writeFile(wirePath, ourLine, { flag: 'a' });
            await vi.waitFor(() => expect(located).toHaveLength(1), { timeout: 3000 });

            // The boundary stays at the size the lock was first confirmed with,
            // so the record appended afterwards is not treated as unmirrored.
            expect(located[0]?.wireBaseline).toMatchObject({
                offset: baselineStats.size,
                lockedSize: baselineStats.size
            });
        } finally {
            await locator.cleanup();
        }
    });

    it('snaps the lock-confirmed boundary down to the last complete record', async () => {
        const sessionDir = await seedSession('session_partial-resume');
        const wirePath = getKimiWirePath(sessionDir);
        const oldLine = JSON.stringify({ type: 'turn.prompt', input: [{ type: 'text', text: 'old turn' }], origin: { kind: 'user' } }) + '\n';
        const ourLine = JSON.stringify({ type: 'turn.prompt', input: [{ type: 'text', text: 'first turn after the lock' }], origin: { kind: 'user' } }) + '\n';
        await writeFile(wirePath, oldLine);
        const startupTimestampMs = Math.round(Date.now() + 60_000);
        await seedLock('session_partial-resume', process.pid, startupTimestampMs);
        const baselineStats = await stat(wirePath);

        const located: LocatedKimiWire[] = [];
        const locator = createKimiWireLocator({
            cwd: workDir,
            startupTimestampMs,
            resumeSessionId: 'session_partial-resume',
            intervalMs: LOCATOR_POLL_MS,
            onLocated: (result) => located.push(result)
        });

        try {
            await locator.prepare();
            vi.mocked(readKimiSessionLock).mockClear();
            locator.activate(process.pid);
            await waitForLockReads(1);

            // The launched child's append is still being written when the next
            // poll measures the journal.
            const split = Math.floor(ourLine.length / 2);
            await writeFile(wirePath, ourLine.slice(0, split), { flag: 'a' });
            await waitForLockReads(2);
            await writeFile(wirePath, ourLine.slice(split), { flag: 'a' });
            await vi.waitFor(() => expect(located).toHaveLength(1), { timeout: 3000 });

            // A boundary inside the record would drop its first bytes.
            expect(located[0]?.wireBaseline).toMatchObject({
                offset: baselineStats.size,
                lockedSize: baselineStats.size
            });
        } finally {
            await locator.cleanup();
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
            expect(located[0]?.wireBaseline?.lockedSize).toBe(Buffer.byteLength(oldLine + ourLine));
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

    it('keeps polling through an identical replacement and publishes on an append', async () => {
        const sessionDir = await seedSession('session_replaced-resume');
        await seedLock('session_replaced-resume', process.pid);
        const wirePath = getKimiWirePath(sessionDir);
        // A whole-second mtime round-trips exactly through utimes on every filesystem.
        const fixedTime = Math.floor(Date.now() / 1000);
        await utimes(wirePath, fixedTime, fixedTime);
        const baselineStats = await stat(wirePath);

        const located: LocatedKimiWire[] = [];
        const locator = createKimiWireLocator({
            cwd: workDir,
            startupTimestampMs: Date.now(),
            resumeSessionId: 'session_replaced-resume',
            intervalMs: 50,
            onLocated: (result) => located.push(result)
        });

        try {
            await locator.prepare();
            locator.activate(process.pid);
            await wait(120);
            expect(located).toHaveLength(0);

            // Replace the file with a different inode holding the same bytes and
            // the same mtime; a byte-for-byte copy is not a change to publish.
            const replacementPath = join(sessionDir, 'agents', 'main', 'wire-replacement.jsonl');
            await writeFile(replacementPath, await readFile(wirePath));
            await utimes(replacementPath, fixedTime, fixedTime);
            await rename(replacementPath, wirePath);

            const replacedStats = await stat(wirePath);
            expect(replacedStats.size).toBe(baselineStats.size);
            expect(replacedStats.mtimeMs).toBe(baselineStats.mtimeMs);
            expect(replacedStats.ino).not.toBe(baselineStats.ino);

            await wait(200);
            expect(located).toHaveLength(0);

            // The session becomes publishable once the journal actually changes.
            await writeFile(wirePath, JSON.stringify({ type: 'turn.prompt', time: Date.now() }) + '\n', { flag: 'a' });
            await wait(200);

            expect(located).toHaveLength(1);
            expect(located[0]?.sessionId).toBe('session_replaced-resume');
        } finally {
            await locator.cleanup();
        }
    });

    it('keeps polling when a same-size replacement cannot be read', async () => {
        const sessionDir = await seedSession('session_unreadable-resume');
        await seedLock('session_unreadable-resume', process.pid);
        const wirePath = getKimiWirePath(sessionDir);
        // A whole-second mtime round-trips exactly through utimes on every filesystem.
        const fixedTime = Math.floor(Date.now() / 1000);
        await utimes(wirePath, fixedTime, fixedTime);
        const baselineStats = await stat(wirePath);

        const located: LocatedKimiWire[] = [];
        const locator = createKimiWireLocator({
            cwd: workDir,
            startupTimestampMs: Date.now(),
            resumeSessionId: 'session_unreadable-resume',
            intervalMs: 50,
            onLocated: (result) => located.push(result)
        });

        try {
            await locator.prepare();
            locator.activate(process.pid);
            await wait(120);
            expect(located).toHaveLength(0);

            // Replace the journal under a new inode with the same bytes and
            // the same mtime, then deny reads: stat still works but the
            // replacement cannot be fingerprinted.
            const replacementPath = join(sessionDir, 'agents', 'main', 'wire-unreadable.jsonl');
            await writeFile(replacementPath, await readFile(wirePath));
            await utimes(replacementPath, fixedTime, fixedTime);
            await rename(replacementPath, wirePath);
            await chmod(wirePath, 0o000);

            const replacedStats = await stat(wirePath);
            expect(replacedStats.size).toBe(baselineStats.size);
            expect(replacedStats.ino).not.toBe(baselineStats.ino);

            await wait(300);
            expect(located).toHaveLength(0);
        } finally {
            await locator.cleanup();
        }
    });

    it('keeps polling through truncation and publishes when a new complete record is appended', async () => {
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
            await wait(120);
            expect(located).toHaveLength(0);

            await writeFile(wirePath, '');
            await wait(200);
            expect(located).toHaveLength(0);

            await writeFile(wirePath, JSON.stringify({ type: 'turn.prompt', time: Date.now() }) + '\n');
            await wait(200);
            expect(located).toHaveLength(1);
            expect(located[0]?.sessionId).toBe('session_truncated-resume');
        } finally {
            await locator.cleanup();
        }
    });

    it('does not read a resume baseline outside the selected workspace', async () => {
        const otherWorkDir = join(tmpdir(), `kimi-other-${Date.now()}-${Math.random().toString(36).slice(2)}`);
        await mkdir(otherWorkDir, { recursive: true });
        try {
            const otherWorkspaceDir = join(homeDir, 'sessions', encodeKimiWorkDirKey(otherWorkDir));
            const otherSessionDir = join(otherWorkspaceDir, 'session_outside');
            await mkdir(join(otherSessionDir, 'agents', 'main'), { recursive: true });
            await writeFile(join(otherSessionDir, 'state.json'), JSON.stringify({ workDir: otherWorkDir }));
            const outsideWirePath = getKimiWirePath(otherSessionDir);
            await writeFile(outsideWirePath, JSON.stringify({ type: 'metadata', protocol_version: '1.4', created_at: Date.now() }) + '\n');

            vi.mocked(hashKimiWirePrefix).mockClear();

            const located: LocatedKimiWire[] = [];
            const locator = createKimiWireLocator({
                cwd: workDir,
                startupTimestampMs: Date.now(),
                resumeSessionId: `../${encodeKimiWorkDirKey(otherWorkDir)}/session_outside`,
                intervalMs: 50,
                onLocated: (result) => located.push(result)
            });

            await locator.prepare();
            locator.activate();
            await wait(200);

            expect(vi.mocked(hashKimiWirePrefix)).not.toHaveBeenCalled();
            expect(located).toHaveLength(0);
            await locator.cleanup();
        } finally {
            if (existsSync(otherWorkDir)) {
                await rm(otherWorkDir, { recursive: true, force: true });
            }
        }
    });

    it('hashes an identical replacement once and reuses the comparison while its identity is unchanged', async () => {
        vi.mocked(hashKimiWirePrefix).mockClear();
        const sessionDir = await seedSession('session_cached-resume');
        await seedLock('session_cached-resume', process.pid);
        const wirePath = getKimiWirePath(sessionDir);
        // A whole-second mtime round-trips exactly through utimes on every filesystem.
        const fixedTime = Math.floor(Date.now() / 1000);
        await utimes(wirePath, fixedTime, fixedTime);

        const located: LocatedKimiWire[] = [];
        const locator = createKimiWireLocator({
            cwd: workDir,
            startupTimestampMs: Date.now(),
            resumeSessionId: 'session_cached-resume',
            intervalMs: 50,
            onLocated: (result) => located.push(result)
        });

        try {
            await locator.prepare();
            locator.activate(process.pid);
            await wait(120);
            // Only the baseline fingerprint has been taken so far.
            expect(hashKimiWirePrefix).toHaveBeenCalledTimes(1);
            expect(located).toHaveLength(0);

            // Byte-identical replacement under a new inode with a restored mtime.
            const replacementPath = join(sessionDir, 'agents', 'main', 'wire-identical.jsonl');
            await writeFile(replacementPath, await readFile(wirePath));
            await utimes(replacementPath, fixedTime, fixedTime);
            await rename(replacementPath, wirePath);

            await wait(250);
            // The replacement is fingerprinted once; later polls reuse the
            // cached identical comparison while the file identity is unchanged.
            expect(hashKimiWirePrefix).toHaveBeenCalledTimes(2);
            expect(located).toHaveLength(0);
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
});
