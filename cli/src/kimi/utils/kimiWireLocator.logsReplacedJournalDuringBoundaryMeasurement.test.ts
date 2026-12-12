import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createKimiWireLocator, encodeKimiWorkDirKey, getKimiWirePath } from './kimiWireLocator';
import { readKimiSessionLock } from './kimiSessionLock';
import { logger } from '@/ui/logger';

vi.mock('node:fs/promises', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:fs/promises')>();
    return { ...actual, stat: vi.fn(actual.stat) };
});
vi.mock('./kimiSessionLock', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./kimiSessionLock')>();
    return { ...actual, readKimiSessionLock: vi.fn(actual.readKimiSessionLock) };
});

describe('locator logs when a resumed journal is replaced during boundary measurement', () => {
    let homeDir: string;
    let workDir: string;
    let previousHome: string | undefined;
    let wirePath = '';

    beforeEach(async () => {
        previousHome = process.env.KIMI_CODE_HOME;
        homeDir = join(tmpdir(), `kimi-home-replaced-${Date.now()}-${Math.random()}`);
        workDir = join(tmpdir(), `kimi-wd-replaced-${Date.now()}-${Math.random()}`);
        await mkdir(homeDir, { recursive: true });
        await mkdir(workDir, { recursive: true });
        process.env.KIMI_CODE_HOME = homeDir;
    });

    afterEach(async () => {
        if (previousHome === undefined) delete process.env.KIMI_CODE_HOME;
        else process.env.KIMI_CODE_HOME = previousHome;
        if (existsSync(homeDir)) await rm(homeDir, { recursive: true, force: true });
        if (existsSync(workDir)) await rm(workDir, { recursive: true, force: true });
        vi.restoreAllMocks();
        vi.mocked(stat).mockReset();
        vi.mocked(readKimiSessionLock).mockReset();
    });

    it('logs when a resumed journal is replaced during boundary measurement', async () => {
        const kimiSid = 'session_replaced';
        const sessionDir = join(homeDir, 'sessions', encodeKimiWorkDirKey(workDir), kimiSid);
        await mkdir(join(sessionDir, 'agents', 'main'), { recursive: true });
        wirePath = getKimiWirePath(sessionDir);
        await writeFile(wirePath, '{"x":1}\n');
        const startupTimestampMs = Date.now() + 60_000;
        vi.mocked(readKimiSessionLock).mockImplementation(async () => ({ pid: process.pid, startedAt: startupTimestampMs }));
        const debug = vi.spyOn(logger, 'debug').mockImplementation(() => undefined);
        const locator = createKimiWireLocator({ cwd: workDir, startupTimestampMs, resumeSessionId: kimiSid, intervalMs: 25, onLocated: () => {} });
        try {
            await locator.prepare();
            const actualStat = vi.mocked(stat).getMockImplementation()!;
            let wireStatCalls = 0;
            vi.mocked(stat).mockImplementation(async (...args) => {
                const result = await actualStat(...args);
                if (String(args[0]) !== wirePath) return result;
                wireStatCalls += 1;
                if (wireStatCalls === 1) return result;
                if (wireStatCalls === 2) {
                    const stats = result as import('node:fs').Stats;
                    return Object.assign(Object.create(Object.getPrototypeOf(stats)), stats, { ino: Number(stats.ino) + 1 });
                }
                return result;
            });
            locator.activate(process.pid);
            await vi.waitFor(() => expect(wireStatCalls).toBeGreaterThanOrEqual(2), { timeout: 3000 });
            await new Promise((r) => setImmediate(r));
            const relevant = debug.mock.calls.filter((c) => String(c[0]).includes('kimi-wire-locator'));
            expect(relevant.some((c) => String(c[0]).includes('skipping this poll') || String(c[0]).includes('Could not measure') || String(c[0]).includes('Could not find'))).toBe(true);
        } finally {
            await locator.cleanup();
        }
    });
});
