import { EventEmitter } from 'node:events';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeKimiWorkDirKey, getKimiWirePath } from './utils/kimiWireLocator';

const spawnMock = vi.hoisted(() => vi.fn());

vi.mock('cross-spawn', () => ({ default: spawnMock }));
vi.mock('@/utils/stdinLifecycle', () => ({ releaseStdinForChild: vi.fn() }));
vi.mock('@/ui/terminalState', () => ({ restoreTerminalState: vi.fn() }));

import { kimiLocalLauncher } from './kimiLocalLauncher';

describe('kimiLocalLauncher pre-spawn and failed-spawn guards', () => {
    let homeDir: string;
    let workDir: string;
    let previousHome: string | undefined;

    beforeEach(async () => {
        previousHome = process.env.KIMI_CODE_HOME;
        homeDir = join(tmpdir(), `kimi-launcher-home-${Date.now()}-${Math.random().toString(36).slice(2)}`);
        workDir = join(tmpdir(), `kimi-launcher-wd-${Date.now()}-${Math.random().toString(36).slice(2)}`);
        await mkdir(homeDir, { recursive: true });
        await mkdir(workDir, { recursive: true });
        process.env.KIMI_CODE_HOME = homeDir;
        spawnMock.mockReset();
    });

    afterEach(async () => {
        if (previousHome === undefined) delete process.env.KIMI_CODE_HOME;
        else process.env.KIMI_CODE_HOME = previousHome;
        await rm(homeDir, { recursive: true, force: true });
        await rm(workDir, { recursive: true, force: true });
    });

    async function seedWire(sessionId: string): Promise<void> {
        const dir = join(homeDir, 'sessions', encodeKimiWorkDirKey(workDir), sessionId);
        await mkdir(join(dir, 'agents', 'main'), { recursive: true });
        await writeFile(join(dir, 'state.json'), JSON.stringify({ workDir }));
        await writeFile(getKimiWirePath(dir), JSON.stringify({ type: 'metadata' }) + '\n');
    }

    function makeSession(opts: { sessionId: string | null; queueSize?: number }) {
        return {
            path: workDir,
            sessionId: opts.sessionId,
            startedBy: 'terminal' as const,
            startingMode: 'local' as const,
            queue: { size: () => opts.queueSize ?? 0, reset: vi.fn(), setOnMessage: vi.fn() },
            client: { rpcHandlerManager: { registerHandler: vi.fn() }, getMetadata: () => ({}), updateMetadata: vi.fn() },
            getPermissionMode: () => 'default',
            getModel: () => undefined,
            onSessionFound: vi.fn(),
            sendUserMessage: vi.fn(),
            sendAgentMessage: vi.fn(),
            sendSessionEvent: vi.fn(),
            recordLocalLaunchFailure: vi.fn()
        };
    }

    it('never adopts a pre-existing resumed journal on spawn ENOENT or pre-launch switch', async () => {
        await seedWire('session_resumed');

        spawnMock.mockImplementationOnce(() => {
            const child = Object.assign(new EventEmitter(), { exitCode: null, killed: false, pid: undefined });
            setTimeout(() => child.emit('error', Object.assign(new Error('spawn kimi ENOENT'), { code: 'ENOENT' })), 40);
            return child;
        });
        const failing = makeSession({ sessionId: 'session_resumed' });
        await expect(kimiLocalLauncher(failing as never, {})).resolves.toBe('exit');
        expect(failing.onSessionFound).not.toHaveBeenCalled();

        spawnMock.mockClear();
        const queued = makeSession({ sessionId: 'session_resumed', queueSize: 1 });
        await expect(kimiLocalLauncher(queued as never, {})).resolves.toBe('switch');
        expect(queued.onSessionFound).not.toHaveBeenCalled();
        expect(spawnMock).not.toHaveBeenCalled();
    });
});
