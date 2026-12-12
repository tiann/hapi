import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { hostname as osHostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKimiWireLocator, encodeKimiWorkDirKey, getKimiWirePath, type LocatedKimiWire } from './kimiWireLocator';
import { readKimiSessionLock } from './kimiSessionLock';
import { createKimiWireScanner } from './kimiWireScanner';

vi.mock('@/modules/watcher/startFileWatcher', () => ({
    startFileWatcher: () => Object.assign(() => {}, { verifyIdentity: () => {} })
}));

vi.mock('./kimiSessionLock', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./kimiSessionLock')>();
    return { ...actual, readKimiSessionLock: vi.fn(actual.readKimiSessionLock) };
});

const line = (text: string): string => JSON.stringify({ type: 'turn.prompt', input: [{ type: 'text', text }], origin: { kind: 'user' } }) + '\n';

describe('locator resume baseline when the prefix cannot be fingerprinted', () => {
    let homeDir: string;
    let workDir: string;
    let previousHome: string | undefined;

    beforeEach(async () => {
        previousHome = process.env.KIMI_CODE_HOME;
        homeDir = join(tmpdir(), `kimi-home-null-prefix-${Date.now()}-${Math.random()}`);
        workDir = join(tmpdir(), `kimi-wd-null-prefix-${Date.now()}-${Math.random()}`);
        await mkdir(homeDir, { recursive: true });
        await mkdir(workDir, { recursive: true });
        process.env.KIMI_CODE_HOME = homeDir;
    });

    afterEach(async () => {
        if (previousHome === undefined) delete process.env.KIMI_CODE_HOME;
        else process.env.KIMI_CODE_HOME = previousHome;
        if (existsSync(homeDir)) await rm(homeDir, { recursive: true, force: true });
        if (existsSync(workDir)) await rm(workDir, { recursive: true, force: true });
        vi.mocked(readKimiSessionLock).mockReset();
    });

    it('does not replay pre-lock records when locator pins lockedSize=0 and prefix cannot be fingerprinted', async () => {
        const kimiSid = 'session_l0';
        const sessionDir = join(homeDir, 'sessions', encodeKimiWorkDirKey(workDir), kimiSid);
        await mkdir(join(sessionDir, 'agents', 'main'), { recursive: true });
        await writeFile(join(sessionDir, 'state.json'), JSON.stringify({ workDir }));
        const wirePath = getKimiWirePath(sessionDir);
        const preLock = line('old');
        await writeFile(wirePath, preLock);
        const p = Buffer.byteLength(preLock);
        const startupTimestampMs = Date.now() + 60_000;
        const lockDir = join(homeDir, 'locks', 'sessions');
        await mkdir(lockDir, { recursive: true });
        await writeFile(join(lockDir, `${kimiSid}.lock`), JSON.stringify({
            version: 1,
            token: 'x',
            pid: process.pid,
            hostname: osHostname(),
            startedAt: startupTimestampMs,
            clientIdentity: 'kimi_code_cli'
        }));

        const hugeCompleteLine = JSON.stringify({ type: 'turn.prompt', input: [{ type: 'text', text: 'x'.repeat(70_000) }], origin: { kind: 'user' } }) + '\n';
        const hugeIncomplete = hugeCompleteLine.slice(0, -1);
        const located: LocatedKimiWire[] = [];
        const locator = createKimiWireLocator({ cwd: workDir, startupTimestampMs, resumeSessionId: kimiSid, intervalMs: 25, onLocated: (x) => located.push(x) });
        try {
            await locator.prepare();
            const read = vi.mocked(readKimiSessionLock).getMockImplementation()!;
            let releaseLockRead!: () => void;
            let lockReadStarted!: () => void;
            const lockReadInFlight = new Promise<void>((r) => { lockReadStarted = r; });
            const released = new Promise<void>((r) => { releaseLockRead = r; });
            vi.mocked(readKimiSessionLock).mockImplementationOnce(async (id) => { lockReadStarted(); await released; return read(id); });
            locator.activate(process.pid);
            await lockReadInFlight;
            await appendFile(wirePath, hugeIncomplete);
            const hugeIncompleteSize = Buffer.byteLength(hugeIncomplete);
            expect(p + hugeIncompleteSize - p).toBeGreaterThan(64 * 1024);
            releaseLockRead();
            await new Promise((r) => setTimeout(r, 100));
            await appendFile(wirePath, '\n');
            await vi.waitFor(() => expect(located).toHaveLength(1), { timeout: 5000 });
            expect(located[0]?.wireBaseline?.lockedSize).toBe(p);

            const generatedBaseline = located[0]?.wireBaseline!;
            const scannerEvents: unknown[] = [];
            const scanner = await createKimiWireScanner({
                wirePath,
                wireBaseline: { ...generatedBaseline, prefixHash: null },
                onEvent: (event) => scannerEvents.push(event)
            });
            try {
                await scanner.flush();
                expect(scannerEvents.some((e) => JSON.stringify(e).includes('"text":"old"'))).toBe(false);
            } finally {
                await scanner.cleanup();
            }
        } finally {
            await locator.cleanup();
        }
    });
});
