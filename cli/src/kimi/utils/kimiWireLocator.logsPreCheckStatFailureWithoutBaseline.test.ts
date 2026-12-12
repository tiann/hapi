import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, rm, stat } from 'node:fs/promises';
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

describe('locator logs when pre-check stat fails before a baseline is captured', () => {
    let homeDir: string;
    let workDir: string;
    let previousHome: string | undefined;
    let wirePath = '';

    beforeEach(async () => {
        previousHome = process.env.KIMI_CODE_HOME;
        homeDir = join(tmpdir(), `kimi-home-nobaseline-${Date.now()}-${Math.random()}`);
        workDir = join(tmpdir(), `kimi-wd-nobaseline-${Date.now()}-${Math.random()}`);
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

    it('logs pre-check stat failure when no baseline was captured', async () => {
        const kimiSid = 'session_missing';
        const sessionDir = join(homeDir, 'sessions', encodeKimiWorkDirKey(workDir), kimiSid);
        await mkdir(join(sessionDir, 'agents', 'main'), { recursive: true });
        wirePath = getKimiWirePath(sessionDir);
        const startupTimestampMs = Date.now() + 60_000;
        const debug = vi.spyOn(logger, 'debug').mockImplementation(() => undefined);
        const locator = createKimiWireLocator({ cwd: workDir, startupTimestampMs, resumeSessionId: kimiSid, intervalMs: 25, onLocated: () => {} });
        try {
            await locator.prepare();
            const actualStat = vi.mocked(stat).getMockImplementation()!;
            let wireStatCalls = 0;
            vi.mocked(stat).mockImplementation(async (...args) => {
                if (String(args[0]) === wirePath) {
                    wireStatCalls += 1;
                    throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
                }
                return actualStat(...args);
            });
            locator.activate(process.pid);
            await vi.waitFor(() => expect(wireStatCalls).toBeGreaterThanOrEqual(2), { timeout: 3000 });
            const relevant = debug.mock.calls.filter((c) => String(c[0]).includes('kimi-wire-locator'));
            expect(relevant.some((c) => String(c[0]).includes('Could not measure') && String(c[0]).includes('skipping this poll'))).toBe(true);
        } finally {
            await locator.cleanup();
        }
    });
});
