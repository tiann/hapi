import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
    existsSync,
    linkSync,
    lstatSync,
    mkdirSync,
    readFileSync,
    realpathSync,
    readdirSync,
    rmSync,
    chmodSync,
    statSync,
    symlinkSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import { resolveHapiHomeDir } from '@/configuration';
import { readProcessStartTime } from './cursorOverlayOwner';
import { homedir, tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import {
    CURSOR_HAPI_MCP_SERVER_ID,
    HAPI_MCP_OVERLAY_HOME_ENV,
    HAPI_MCP_OVERLAY_PID_ENV,
    cursorHapiMcpServerId,
    installCursorMcpOverlay,
    isProcessAlive,
    readLockOwner,
    resolveCursorMcpConfigDir,
    withMcpJsonLock,
    writeMcpJsonAtomic,
} from './cursorMcpOverlay';

describe('installCursorMcpOverlay', () => {
    const roots: string[] = [];
    /** Unit tests must not shell out to a real Cursor `agent` binary. */
    const noopEnable = () => ({ status: 0 });
    const previousMcpConfigDir = process.env.HAPI_CURSOR_MCP_CONFIG_DIR;
    const previousCursorConfigDir = process.env.CURSOR_CONFIG_DIR;

    afterEach(() => {
        for (const root of roots.splice(0)) {
            rmSync(root, { recursive: true, force: true });
        }
        if (previousMcpConfigDir === undefined) {
            delete process.env.HAPI_CURSOR_MCP_CONFIG_DIR;
        } else {
            process.env.HAPI_CURSOR_MCP_CONFIG_DIR = previousMcpConfigDir;
        }
        if (previousCursorConfigDir === undefined) {
            delete process.env.CURSOR_CONFIG_DIR;
        } else {
            process.env.CURSOR_CONFIG_DIR = previousCursorConfigDir;
        }
    });

    function makeProjectDir(initialMcpJson?: string): string {
        const root = join(tmpdir(), `hapi-cursor-mcp-${randomUUID()}`);
        mkdirSync(root, { recursive: true });
        roots.push(root);
        if (initialMcpJson !== undefined) {
            mkdirSync(join(root, '.cursor'), { recursive: true });
            writeFileSync(join(root, '.cursor', 'mcp.json'), initialMcpJson, 'utf-8');
        }
        return root;
    }

    it('defaults MCP config dir to ~/.cursor (following a relocated home symlink)', () => {
        delete process.env.HAPI_CURSOR_MCP_CONFIG_DIR;
        delete process.env.CURSOR_CONFIG_DIR;
        const homeCursor = join(homedir(), '.cursor');
        const expected = existsSync(homeCursor) ? realpathSync(homeCursor) : homeCursor;
        expect(resolveCursorMcpConfigDir()).toBe(expected);
        expect(resolveCursorMcpConfigDir('/tmp/custom-cursor')).toBe('/tmp/custom-cursor');
    });

    it('resolves a relative CURSOR_CONFIG_DIR against the install cwd', () => {
        const root = join(tmpdir(), `hapi-cursor-rel-${randomUUID()}`);
        const configDir = join(root, 'cursor-home');
        mkdirSync(configDir, { recursive: true });
        roots.push(root);
        const previousCwd = process.cwd();
        try {
            process.chdir(root);
            process.env.CURSOR_CONFIG_DIR = 'cursor-home';
            delete process.env.HAPI_CURSOR_MCP_CONFIG_DIR;
            expect(resolveCursorMcpConfigDir()).toBe(configDir);
            const sessionDir = join(root, 'session');
            mkdirSync(sessionDir, { recursive: true });
            process.chdir(sessionDir);
            // Absolute export must still point at the install-time tree.
            expect(resolveCursorMcpConfigDir(configDir)).toBe(configDir);
        } finally {
            process.chdir(previousCwd);
        }
    });

    it('honors CURSOR_CONFIG_DIR over the legacy HAPI alias', () => {
        const cursorNative = join(tmpdir(), `hapi-cursor-native-${randomUUID()}`);
        const hapiAlias = join(tmpdir(), `hapi-cursor-alias-${randomUUID()}`);
        mkdirSync(cursorNative, { recursive: true });
        mkdirSync(hapiAlias, { recursive: true });
        roots.push(cursorNative, hapiAlias);
        process.env.CURSOR_CONFIG_DIR = cursorNative;
        process.env.HAPI_CURSOR_MCP_CONFIG_DIR = hapiAlias;
        expect(resolveCursorMcpConfigDir()).toBe(cursorNative);
    });

    it('honors HAPI_CURSOR_MCP_CONFIG_DIR when CURSOR_CONFIG_DIR is unset', () => {
        const custom = join(tmpdir(), `hapi-cursor-mcp-env-${randomUUID()}`);
        mkdirSync(custom, { recursive: true });
        roots.push(custom);
        delete process.env.CURSOR_CONFIG_DIR;
        process.env.HAPI_CURSOR_MCP_CONFIG_DIR = custom;
        expect(resolveCursorMcpConfigDir()).toBe(custom);
    });

    it('syncs CURSOR_CONFIG_DIR when installing so agent mcp enable reads the same tree', () => {
        const custom = join(tmpdir(), `hapi-cursor-sync-${randomUUID()}`);
        mkdirSync(custom, { recursive: true });
        roots.push(custom);
        delete process.env.CURSOR_CONFIG_DIR;
        process.env.HAPI_CURSOR_MCP_CONFIG_DIR = custom;
        const cwd = makeProjectDir();
        let enableEnv: NodeJS.ProcessEnv | undefined;
        installCursorMcpOverlay(cwd, { command: 'echo', args: ['bridge'] }, {
            serverId: 'hapi-sync-test',
            mcpConfigDir: custom,
            enableCursorMcp: () => {
                enableEnv = { ...process.env };
                return { status: 0 };
            },
        });
        expect(process.env.CURSOR_CONFIG_DIR).toBe(custom);
        expect(enableEnv?.CURSOR_CONFIG_DIR).toBe(custom);
    });

    it('passes the exact install cursorDir into enable when symlink target has trailing whitespace', () => {
        const cwd = makeProjectDir();
        const realCursorDir = join(cwd, 'real-cursor ');
        mkdirSync(realCursorDir, { recursive: true });
        const link = join(cwd, '.cursor');
        symlinkSync(realCursorDir, link);
        let seenDir: string | undefined;
        installCursorMcpOverlay(cwd, { command: 'echo', args: ['bridge'] }, {
            serverId: 'hapi-trailing-space',
            mcpConfigDir: link,
            enableCursorMcp: (_cwd, _id, cursorDir) => {
                seenDir = cursorDir;
                return { status: 0 };
            },
        });
        expect(seenDir).toBe(realpathSync(realCursorDir));
        expect(seenDir?.endsWith(' ')).toBe(true);
        expect(existsSync(join(seenDir!, 'mcp.json'))).toBe(true);
    });

    it('preserves CURSOR_CONFIG_DIR trailing whitespace across a second same-process install', () => {
        const cwd = makeProjectDir();
        const realCursorDir = join(cwd, 'real-cursor-reinstall ');
        mkdirSync(realCursorDir, { recursive: true });
        const link = join(cwd, '.cursor');
        symlinkSync(realCursorDir, link);

        installCursorMcpOverlay(cwd, { command: 'echo', args: ['bridge'] }, {
            serverId: 'hapi-reinstall-1',
            mcpConfigDir: link,
            enableCursorMcp: noopEnable,
        });
        const exported = process.env.CURSOR_CONFIG_DIR;
        expect(exported?.endsWith(' ')).toBe(true);

        let seenDir: string | undefined;
        installCursorMcpOverlay(cwd, { command: 'echo', args: ['bridge'] }, {
            serverId: 'hapi-reinstall-2',
            // No mcpConfigDir — second install must honor exported CURSOR_CONFIG_DIR as-is.
            enableCursorMcp: (_cwd, _id, cursorDir) => {
                seenDir = cursorDir;
                return { status: 0 };
            },
        });
        expect(seenDir).toBe(exported);
        expect(seenDir?.endsWith(' ')).toBe(true);
        expect(existsSync(join(seenDir!, 'mcp.json'))).toBe(true);
    });

    it('records an HAPI_HOME path that contains spaces as overlay configuration', () => {
        const previousHome = process.env.HAPI_HOME
        const spacedHome = join(tmpdir(), 'Jane Doe', '.hapi')
        process.env.HAPI_HOME = spacedHome
        try {
            const cwd = makeProjectDir()
            const serverId = cursorHapiMcpServerId('session-spaced-home')
            const mcpPath = join(cwd, '.cursor', 'mcp.json')
            const handle = installCursorMcpOverlay(cwd, {
                command: '/bin/hapi',
                args: ['mcp', '--url', 'http://127.0.0.1:12345/'],
            }, { serverId, enableCursorMcp: noopEnable, mcpConfigDir: join(cwd, '.cursor') })
            const merged = JSON.parse(readFileSync(mcpPath, 'utf-8')) as {
                mcpServers: Record<string, { env?: Record<string, string> }>
            }
            expect(merged.mcpServers[serverId]?.env?.[HAPI_MCP_OVERLAY_HOME_ENV]).toBe(resolveHapiHomeDir())
            expect(merged.mcpServers[serverId]?.env?.[HAPI_MCP_OVERLAY_HOME_ENV]).toContain('Jane Doe')
            expect(merged.mcpServers[serverId]?.env?.HAPI_CURSOR_ORIGIN_SESSION_ID).toBeUndefined()
            handle.cleanup()
        } finally {
            if (previousHome === undefined) delete process.env.HAPI_HOME
            else process.env.HAPI_HOME = previousHome
        }
    })

    it('writes per-session bridge into .cursor/mcp.json and removes only that id on cleanup', () => {
        const cwd = makeProjectDir(JSON.stringify({
            mcpServers: {
                other: { command: 'echo', args: ['x'] },
            },
        }, null, 2));
        const serverId = cursorHapiMcpServerId('session-a');

        const mcpPath = join(cwd, '.cursor', 'mcp.json');

        const handle = installCursorMcpOverlay(cwd, {
            command: '/bin/hapi',
            args: ['mcp', '--url', 'http://127.0.0.1:12345/'],
        }, { serverId, enableCursorMcp: noopEnable, mcpConfigDir: join(cwd, '.cursor') });

        const merged = JSON.parse(readFileSync(mcpPath, 'utf-8')) as {
            mcpServers: Record<string, { command: string; args: string[] }>;
        };
        expect(merged.mcpServers.other).toEqual({ command: 'echo', args: ['x'] });
        expect(merged.mcpServers[serverId]).toEqual({
            command: '/bin/hapi',
            args: ['mcp', '--url', 'http://127.0.0.1:12345/'],
            env: {
                [HAPI_MCP_OVERLAY_PID_ENV]: String(process.pid),
                HAPI_MCP_OVERLAY_PID_START: readProcessStartTime(process.pid),
                [HAPI_MCP_OVERLAY_HOME_ENV]: resolveHapiHomeDir(),
            },
        });
        expect(merged.mcpServers[CURSOR_HAPI_MCP_SERVER_ID]).toBeUndefined();

        handle.cleanup();
        const after = JSON.parse(readFileSync(mcpPath, 'utf-8')) as {
            mcpServers: Record<string, { command: string; args: string[] }>;
        };
        expect(after.mcpServers.other).toEqual({ command: 'echo', args: ['x'] });
        expect(after.mcpServers[serverId]).toBeUndefined();
    });

    it('keeps live sibling hapi overlays enabled when a second session installs', () => {
        const cwd = makeProjectDir(JSON.stringify({
            mcpServers: {
                other: { command: 'echo', args: ['x'] },
                'hapi-docs': { command: 'echo', args: ['user-owned'] },
            },
        }, null, 2));
        const idA = cursorHapiMcpServerId('session-a');
        const idB = cursorHapiMcpServerId('session-b');
        const enabled: string[] = [];
        const recordEnable = (_cwd: string, id: string) => {
            enabled.push(id);
            return { status: 0 };
        };

        const handleA = installCursorMcpOverlay(cwd, {
            command: '/bin/hapi',
            args: ['mcp', '--url', 'http://127.0.0.1:1111/'],
        }, {
            serverId: idA,
            enableCursorMcp: recordEnable,
            mcpConfigDir: join(cwd, '.cursor'),
        });

        const handleB = installCursorMcpOverlay(cwd, {
            command: '/bin/hapi',
            args: ['mcp', '--url', 'http://127.0.0.1:2222/'],
        }, {
            serverId: idB,
            enableCursorMcp: recordEnable,
            mcpConfigDir: join(cwd, '.cursor'),
        });

        const mcpPath = join(cwd, '.cursor', 'mcp.json');
        const both = JSON.parse(readFileSync(mcpPath, 'utf-8')) as {
            mcpServers: Record<string, unknown>;
        };
        expect(enabled).toEqual([idA, idB]);
        expect(both.mcpServers[idA]).toBeDefined();
        expect(both.mcpServers[idB]).toBeDefined();
        expect(both.mcpServers['hapi-docs']).toEqual({ command: 'echo', args: ['user-owned'] });
        expect(both.mcpServers.other).toEqual({ command: 'echo', args: ['x'] });

        handleB.cleanup();
        const afterB = JSON.parse(readFileSync(mcpPath, 'utf-8')) as {
            mcpServers: Record<string, unknown>;
        };
        expect(afterB.mcpServers[idA]).toBeDefined();
        expect(afterB.mcpServers[idB]).toBeUndefined();
        expect(afterB.mcpServers['hapi-docs']).toEqual({ command: 'echo', args: ['user-owned'] });

        handleA.cleanup();
    });

    it('leaves a newer session bridge intact when an older session cleans up first', () => {
        const cwd = makeProjectDir(JSON.stringify({
            mcpServers: {
                other: { command: 'echo', args: ['x'] },
            },
        }, null, 2));
        const mcpPath = join(cwd, '.cursor', 'mcp.json');
        const idA = cursorHapiMcpServerId('session-a');
        const idB = cursorHapiMcpServerId('session-b');

        const handleA = installCursorMcpOverlay(cwd, {
            command: '/bin/hapi',
            args: ['mcp', '--url', 'http://127.0.0.1:1111/'],
        }, { serverId: idA, enableCursorMcp: noopEnable, mcpConfigDir: join(cwd, '.cursor') });

        const handleB = installCursorMcpOverlay(cwd, {
            command: '/bin/hapi',
            args: ['mcp', '--url', 'http://127.0.0.1:2222/'],
        }, { serverId: idB, enableCursorMcp: noopEnable, mcpConfigDir: join(cwd, '.cursor') });

        handleA.cleanup();

        const afterA = JSON.parse(readFileSync(mcpPath, 'utf-8')) as {
            mcpServers: Record<string, { command: string; args: string[] }>;
        };
        expect(afterA.mcpServers[idA]).toBeUndefined();
        expect(afterA.mcpServers[idB]).toEqual({
            command: '/bin/hapi',
            args: ['mcp', '--url', 'http://127.0.0.1:2222/'],
            env: {
                [HAPI_MCP_OVERLAY_PID_ENV]: String(process.pid),
                HAPI_MCP_OVERLAY_PID_START: readProcessStartTime(process.pid),
                [HAPI_MCP_OVERLAY_HOME_ENV]: resolveHapiHomeDir(),
            },
        });

        handleB.cleanup();

        const afterB = JSON.parse(readFileSync(mcpPath, 'utf-8')) as {
            mcpServers: Record<string, { command: string; args: string[] }>;
        };
        expect(afterB.mcpServers[idB]).toBeUndefined();
        expect(afterB.mcpServers.other).toEqual({ command: 'echo', args: ['x'] });
    });

    it('preserves mcpServers keys added during the session on cleanup', () => {
        const cwd = makeProjectDir(JSON.stringify({
            mcpServers: {
                other: { command: 'echo', args: ['x'] },
            },
        }, null, 2));
        const serverId = cursorHapiMcpServerId('session-a');

        const mcpPath = join(cwd, '.cursor', 'mcp.json');
        const handle = installCursorMcpOverlay(cwd, {
            command: '/bin/hapi',
            args: ['mcp', '--url', 'http://127.0.0.1:12345/'],
        }, { serverId, enableCursorMcp: noopEnable, mcpConfigDir: join(cwd, '.cursor') });

        writeFileSync(mcpPath, JSON.stringify({
            mcpServers: {
                other: { command: 'echo', args: ['x'] },
                [serverId]: {
                    command: '/bin/hapi',
                    args: ['mcp', '--url', 'http://127.0.0.1:12345/'],
                },
                concurrent: { command: 'npx', args: ['-y', 'some-mcp'] },
            },
        }, null, 2) + '\n', 'utf-8');

        handle.cleanup();

        const after = JSON.parse(readFileSync(mcpPath, 'utf-8')) as {
            mcpServers: Record<string, { command: string; args: string[] }>;
        };
        expect(after.mcpServers.other).toEqual({ command: 'echo', args: ['x'] });
        expect(after.mcpServers.concurrent).toEqual({ command: 'npx', args: ['-y', 'some-mcp'] });
        expect(after.mcpServers[serverId]).toBeUndefined();
    });

    it('preserves env-only concurrent edits on the overlay entry during cleanup', () => {
        const cwd = makeProjectDir(JSON.stringify({
            mcpServers: {
                other: { command: 'echo', args: ['x'] },
            },
        }, null, 2));
        const serverId = cursorHapiMcpServerId('session-env');
        const mcpPath = join(cwd, '.cursor', 'mcp.json');
        const handle = installCursorMcpOverlay(cwd, {
            command: '/bin/hapi',
            args: ['mcp', '--url', 'http://127.0.0.1:12345/'],
        }, { serverId, enableCursorMcp: noopEnable, mcpConfigDir: join(cwd, '.cursor') });

        writeFileSync(mcpPath, JSON.stringify({
            mcpServers: {
                other: { command: 'echo', args: ['x'] },
                [serverId]: {
                    command: '/bin/hapi',
                    args: ['mcp', '--url', 'http://127.0.0.1:12345/'],
                    env: {
                        [HAPI_MCP_OVERLAY_PID_ENV]: String(process.pid),
                        USER_TOKEN: 'keep-me',
                    },
                },
            },
        }, null, 2) + '\n', 'utf-8');

        handle.cleanup();

        const after = JSON.parse(readFileSync(mcpPath, 'utf-8')) as {
            mcpServers: Record<string, { command: string; args: string[]; env?: Record<string, string> }>;
        };
        expect(after.mcpServers[serverId]).toEqual({
            command: '/bin/hapi',
            args: ['mcp', '--url', 'http://127.0.0.1:12345/'],
            env: {
                [HAPI_MCP_OVERLAY_PID_ENV]: String(process.pid),
                USER_TOKEN: 'keep-me',
            },
        });
    });

    it('restores a pre-existing entry for the same server id instead of deleting it', () => {
        const serverId = cursorHapiMcpServerId('session-a');
        const prior = { command: 'old-hapi', args: ['mcp'] };
        const cwd = makeProjectDir(JSON.stringify({
            mcpServers: {
                [serverId]: prior,
            },
        }, null, 2));

        const mcpPath = join(cwd, '.cursor', 'mcp.json');
        const handle = installCursorMcpOverlay(cwd, {
            command: '/bin/hapi',
            args: ['mcp', '--url', 'http://127.0.0.1:12345/'],
        }, { serverId, enableCursorMcp: noopEnable, mcpConfigDir: join(cwd, '.cursor') });

        handle.cleanup();

        const after = JSON.parse(readFileSync(mcpPath, 'utf-8')) as {
            mcpServers: Record<string, { command: string; args: string[] }>;
        };
        expect(after.mcpServers[serverId]).toEqual(prior);
    });

    it('does not touch a legacy shared hapi key when using a per-session id', () => {
        const legacyHapi = { command: 'user-hapi', args: ['mcp', '--custom'] };
        const cwd = makeProjectDir(JSON.stringify({
            mcpServers: {
                [CURSOR_HAPI_MCP_SERVER_ID]: legacyHapi,
            },
        }, null, 2));
        const serverId = cursorHapiMcpServerId('session-a');

        const mcpPath = join(cwd, '.cursor', 'mcp.json');
        const handle = installCursorMcpOverlay(cwd, {
            command: '/bin/hapi',
            args: ['mcp', '--url', 'http://127.0.0.1:12345/'],
        }, { serverId, enableCursorMcp: noopEnable, mcpConfigDir: join(cwd, '.cursor') });

        handle.cleanup();

        const after = JSON.parse(readFileSync(mcpPath, 'utf-8')) as {
            mcpServers: Record<string, { command: string; args: string[] }>;
        };
        expect(after.mcpServers[CURSOR_HAPI_MCP_SERVER_ID]).toEqual(legacyHapi);
        expect(after.mcpServers[serverId]).toBeUndefined();
    });

    it('preserves a mid-session replacement of the session entry on cleanup', () => {
        const cwd = makeProjectDir(JSON.stringify({
            mcpServers: {
                other: { command: 'echo', args: ['x'] },
            },
        }, null, 2));
        const serverId = cursorHapiMcpServerId('session-a');

        const mcpPath = join(cwd, '.cursor', 'mcp.json');
        const handle = installCursorMcpOverlay(cwd, {
            command: '/bin/hapi',
            args: ['mcp', '--url', 'http://127.0.0.1:12345/'],
        }, { serverId, enableCursorMcp: noopEnable, mcpConfigDir: join(cwd, '.cursor') });

        const userOwned = { command: 'user-hapi', args: ['mcp', '--custom'] };
        writeFileSync(mcpPath, JSON.stringify({
            mcpServers: {
                other: { command: 'echo', args: ['x'] },
                [serverId]: userOwned,
            },
        }, null, 2) + '\n', 'utf-8');

        handle.cleanup();

        const after = JSON.parse(readFileSync(mcpPath, 'utf-8')) as {
            mcpServers: Record<string, { command: string; args: string[] }>;
        };
        expect(after.mcpServers[serverId]).toEqual(userOwned);
        expect(after.mcpServers.other).toEqual({ command: 'echo', args: ['x'] });
    });

    it('creates .cursor/mcp.json when missing and removes file when only the session entry was present', () => {
        const cwd = makeProjectDir();
        const serverId = cursorHapiMcpServerId('session-a');
        expect(existsSync(join(cwd, '.cursor', 'mcp.json'))).toBe(false);

        const handle = installCursorMcpOverlay(cwd, {
            command: 'hapi',
            args: ['mcp', '--url', 'http://127.0.0.1:9999/'],
        }, { serverId, enableCursorMcp: noopEnable, mcpConfigDir: join(cwd, '.cursor') });

        const mcpPath = join(cwd, '.cursor', 'mcp.json');
        expect(existsSync(mcpPath)).toBe(true);

        handle.cleanup();
        expect(existsSync(mcpPath)).toBe(false);
    });

    it('throws when existing .cursor/mcp.json is not valid JSON', () => {
        const cwd = makeProjectDir('{ not-json');
        expect(() => installCursorMcpOverlay(cwd, {
            command: 'hapi',
            args: ['mcp', '--url', 'http://127.0.0.1:9999/'],
        }, { serverId: cursorHapiMcpServerId('session-a'), enableCursorMcp: noopEnable, mcpConfigDir: join(cwd, '.cursor') })).toThrow();
        // Malformed project config must stay untouched for the launcher try/catch path.
        expect(readFileSync(join(cwd, '.cursor', 'mcp.json'), 'utf-8')).toBe('{ not-json');
    });

    it('prunes dead hapi-* overlays stamped with HAPI_MCP_OVERLAY_PID on install', () => {
        // spawnSync waits for exit; the returned pid is then dead.
        const probe = spawnSync(process.execPath, ['-e', ''], { encoding: 'utf-8' });
        const exitedPid = probe.pid;
        expect(typeof exitedPid).toBe('number');
        expect(isProcessAlive(exitedPid!)).toBe(false);

        const cwd = makeProjectDir(JSON.stringify({
            mcpServers: {
                other: { command: 'echo', args: ['x'] },
                'hapi-dead': {
                    command: '/bin/hapi',
                    args: ['mcp', '--url', 'http://127.0.0.1:1111/'],
                    env: { [HAPI_MCP_OVERLAY_PID_ENV]: String(exitedPid) },
                },
                'hapi-live': {
                    command: '/bin/hapi',
                    args: ['mcp', '--url', 'http://127.0.0.1:2222/'],
                    env: { [HAPI_MCP_OVERLAY_PID_ENV]: String(process.pid) },
                },
                'hapi-user': {
                    command: 'user-owned',
                    args: [],
                },
            },
        }, null, 2));
        const mcpPath = join(cwd, '.cursor', 'mcp.json');
        const serverId = cursorHapiMcpServerId('session-a');

        const handle = installCursorMcpOverlay(cwd, {
            command: '/bin/hapi',
            args: ['mcp', '--url', 'http://127.0.0.1:3333/'],
        }, { serverId, enableCursorMcp: noopEnable, mcpConfigDir: join(cwd, '.cursor') });

        const merged = JSON.parse(readFileSync(mcpPath, 'utf-8')) as {
            mcpServers: Record<string, { command: string; args?: string[]; env?: Record<string, string> }>;
        };
        expect(merged.mcpServers['hapi-dead']).toBeUndefined();
        expect(merged.mcpServers['hapi-live']?.command).toBe('/bin/hapi');
        expect(merged.mcpServers['hapi-user']?.command).toBe('user-owned');
        expect(merged.mcpServers.other).toEqual({ command: 'echo', args: ['x'] });
        expect(merged.mcpServers[serverId]?.env?.[HAPI_MCP_OVERLAY_PID_ENV]).toBe(String(process.pid));

        handle.cleanup();
    });

    it('refuses a symlinked .cursor/mcp.json and leaves the external target unchanged', () => {
        const cwd = makeProjectDir();
        const cursorDir = join(cwd, '.cursor');
        mkdirSync(cursorDir, { recursive: true });
        const realConfig = join(cwd, 'shared-mcp.json');
        const original = `${JSON.stringify({
            mcpServers: {
                other: { command: 'echo', args: ['x'] },
            },
        }, null, 2)}\n`;
        writeFileSync(realConfig, original, 'utf-8');
        const mcpPath = join(cursorDir, 'mcp.json');
        symlinkSync(realConfig, mcpPath);

        expect(() => installCursorMcpOverlay(cwd, {
            command: '/bin/hapi',
            args: ['mcp', '--url', 'http://127.0.0.1:12345/'],
        }, { serverId: cursorHapiMcpServerId('session-a'), enableCursorMcp: noopEnable, mcpConfigDir: join(cwd, '.cursor') })).toThrow(
            /Refusing to write a symlinked Cursor MCP config/
        );

        expect(lstatSync(mcpPath).isSymbolicLink()).toBe(true);
        expect(readFileSync(realConfig, 'utf-8')).toBe(original);
    });

    it('follows a relocated .cursor directory symlink and writes mcp.json on the real target', () => {
        const cwd = makeProjectDir();
        const realCursorDir = join(cwd, 'real-cursor');
        mkdirSync(realCursorDir, { recursive: true });
        const externalMcp = join(realCursorDir, 'mcp.json');
        writeFileSync(externalMcp, `${JSON.stringify({
            mcpServers: {
                other: { command: 'echo', args: ['keep'] },
            },
        }, null, 2)}\n`, 'utf-8');
        symlinkSync(realCursorDir, join(cwd, '.cursor'));

        const serverId = cursorHapiMcpServerId('session-a');
        const handle = installCursorMcpOverlay(cwd, {
            command: '/bin/hapi',
            args: ['mcp', '--url', 'http://127.0.0.1:12345/'],
        }, { serverId, enableCursorMcp: noopEnable, mcpConfigDir: join(cwd, '.cursor') });

        const written = JSON.parse(readFileSync(externalMcp, 'utf-8')) as {
            mcpServers: Record<string, { command: string }>;
        };
        expect(written.mcpServers[serverId]?.command).toBe('/bin/hapi');
        expect(written.mcpServers.other).toEqual({ command: 'echo', args: ['keep'] });

        handle.cleanup();
        const after = JSON.parse(readFileSync(externalMcp, 'utf-8')) as {
            mcpServers: Record<string, unknown>;
        };
        expect(after.mcpServers[serverId]).toBeUndefined();
        expect(after.mcpServers.other).toEqual({ command: 'echo', args: ['keep'] });
    });

    it('writeMcpJsonAtomic preserves restrictive mode and cleans up tmp on failure path', () => {
        const cwd = makeProjectDir();
        mkdirSync(join(cwd, '.cursor'), { recursive: true });
        const mcpPath = join(cwd, '.cursor', 'mcp.json');
        writeFileSync(mcpPath, `${JSON.stringify({ mcpServers: {} }, null, 2)}\n`, {
            encoding: 'utf-8',
            mode: 0o600,
        });

        writeMcpJsonAtomic(mcpPath, {
            mcpServers: { a: { command: 'a', args: [] } },
        });

        expect(statSync(mcpPath).mode & 0o777).toBe(0o600);
        expect(JSON.parse(readFileSync(mcpPath, 'utf-8')).mcpServers.a.command).toBe('a');
        expect(readdirSync(join(cwd, '.cursor')).filter((name) => name.endsWith('.tmp'))).toEqual([]);
    });

    it('writeMcpJsonAtomic replaces via rename and withMcpJsonLock serializes writers', () => {
        const cwd = makeProjectDir();
        const mcpPath = join(cwd, '.cursor', 'mcp.json');
        mkdirSync(join(cwd, '.cursor'), { recursive: true });
        const lockPath = `${mcpPath}.hapi.lock`;

        writeMcpJsonAtomic(mcpPath, {
            mcpServers: { a: { command: 'a', args: [] } },
        });
        expect(JSON.parse(readFileSync(mcpPath, 'utf-8')).mcpServers.a.command).toBe('a');

        const order: string[] = [];
        withMcpJsonLock(lockPath, () => {
            order.push('outer-enter');
            expect(readLockOwner(lockPath)?.pid).toBe(process.pid);
            // Second exclusive link onto the same path must fail while held.
            const other = `${lockPath}.other.tmp`;
            writeFileSync(other, JSON.stringify({ pid: process.pid, token: 'other' }), {
                encoding: 'utf-8',
                mode: 0o600,
            });
            expect(() => linkSync(other, lockPath)).toThrow();
            unlinkSync(other);
            order.push('outer-exit');
        });
        expect(order).toEqual(['outer-enter', 'outer-exit']);
        expect(existsSync(lockPath)).toBe(false);
    });

    it('withMcpJsonLock only unlinks its own token (does not delete a successor lock)', () => {
        const cwd = makeProjectDir();
        mkdirSync(join(cwd, '.cursor'), { recursive: true });
        const lockPath = join(cwd, '.cursor', 'mcp.json.hapi.lock');

        let releasedOwnerToken: string | undefined;
        withMcpJsonLock(lockPath, () => {
            const owner = readLockOwner(lockPath);
            expect(owner?.pid).toBe(process.pid);
            releasedOwnerToken = owner?.token;
            // Simulate a successor stealing the path while we still hold the fd conceptually:
            // write a different owner into the lock path after our create (race successor).
            writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'successor-token' }), 'utf-8');
        });
        // Original owner must not unlink the successor's lock.
        expect(existsSync(lockPath)).toBe(true);
        expect(readLockOwner(lockPath)?.token).toBe('successor-token');
        expect(releasedOwnerToken).toBeTruthy();
        unlinkSync(lockPath);
    });

    it('cleanup preserves concurrent top-level mcp.json fields when servers are empty', () => {
        const cwd = makeProjectDir();
        const serverId = cursorHapiMcpServerId('session-a');
        const mcpPath = join(cwd, '.cursor', 'mcp.json');

        const handle = installCursorMcpOverlay(cwd, {
            command: '/bin/hapi',
            args: ['mcp', '--url', 'http://127.0.0.1:12345/'],
        }, { serverId, enableCursorMcp: noopEnable, mcpConfigDir: join(cwd, '.cursor') });

        writeFileSync(mcpPath, JSON.stringify({
            mcpServers: {
                [serverId]: {
                    command: '/bin/hapi',
                    args: ['mcp', '--url', 'http://127.0.0.1:12345/'],
                },
            },
            inputs: [{ id: 'keep-me' }],
        }, null, 2) + '\n', 'utf-8');

        handle.cleanup();

        const after = JSON.parse(readFileSync(mcpPath, 'utf-8')) as {
            mcpServers: Record<string, unknown>;
            inputs: unknown[];
        };
        expect(after.mcpServers[serverId]).toBeUndefined();
        expect(after.inputs).toEqual([{ id: 'keep-me' }]);
        expect(existsSync(mcpPath)).toBe(true);
    });

    it('isProcessAlive treats EPERM as alive and ESRCH as dead', () => {
        expect(isProcessAlive(process.pid)).toBe(true);
        expect(isProcessAlive(2_147_483_646)).toBe(false);
    });

    it('fails closed on a stale lock instead of pathname-stealing', () => {
        const cwd = makeProjectDir();
        mkdirSync(join(cwd, '.cursor'), { recursive: true });
        const lockPath = join(cwd, '.cursor', 'mcp.json.hapi.lock');
        writeFileSync(lockPath, JSON.stringify({ pid: 2_147_483_646, token: 'dead-owner' }), 'utf-8');

        expect(() => withMcpJsonLock(lockPath, () => {})).toThrow(/Stale Cursor MCP overlay lock/);
        expect(readLockOwner(lockPath)?.token).toBe('dead-owner');
    });

    it('enables MCP with the selected absolute Cursor executable when PATH has no agent', () => {
        const cwd = makeProjectDir();
        const selectedDir = join(tmpdir(), `hapi-cursor-mcp-bin-${randomUUID()}`);
        mkdirSync(selectedDir, { recursive: true });
        roots.push(selectedDir);
        const windows = process.platform === 'win32';
        const selected = join(selectedDir, windows ? 'cursor-agent.cmd' : 'cursor-agent');
        const logPath = join(selectedDir, 'enable.log');
        writeFileSync(
            selected,
            windows
                ? `@echo off\r\necho %* > "${logPath}"\r\nexit /b 0\r\n`
                : `#!/bin/sh\nprintf '%s\\n' "$0 $*" > "${logPath}"\nexit 0\n`
        );
        if (!windows) {
            chmodSync(selected, 0o755);
        }
        const previousPath = process.env.HAPI_CURSOR_PATH;
        const previousPathEnv = process.env.PATH;
        process.env.HAPI_CURSOR_PATH = selected;
        process.env.PATH = selectedDir;
        try {
            installCursorMcpOverlay(cwd, { command: 'echo', args: ['bridge'] }, {
                serverId: 'hapi-selected-enable',
                mcpConfigDir: join(cwd, '.cursor'),
            });
            expect(readFileSync(logPath, 'utf-8')).toContain('mcp enable hapi-selected-enable');
        } finally {
            if (previousPath === undefined) delete process.env.HAPI_CURSOR_PATH;
            else process.env.HAPI_CURSOR_PATH = previousPath;
            if (previousPathEnv === undefined) delete process.env.PATH;
            else process.env.PATH = previousPathEnv;
        }
    });

    it('rolls back mcp.json and throws when agent mcp enable fails', () => {
        const prior = { command: 'user-hapi', args: ['mcp'] };
        const cwd = makeProjectDir(JSON.stringify({
            mcpServers: {
                [CURSOR_HAPI_MCP_SERVER_ID]: prior,
                other: { command: 'echo', args: ['x'] },
            },
        }, null, 2));
        const serverId = cursorHapiMcpServerId('session-a');
        const mcpPath = join(cwd, '.cursor', 'mcp.json');

        expect(() => installCursorMcpOverlay(cwd, {
            command: '/bin/hapi',
            args: ['mcp', '--url', 'http://127.0.0.1:12345/'],
        }, {
            serverId,
            enableCursorMcp: () => ({ status: 1, stderr: 'enable denied' }),
            mcpConfigDir: join(cwd, '.cursor'),
        })).toThrow(/agent mcp enable/);

        const after = JSON.parse(readFileSync(mcpPath, 'utf-8')) as {
            mcpServers: Record<string, { command: string; args: string[] }>;
        };
        expect(after.mcpServers[serverId]).toBeUndefined();
        expect(after.mcpServers[CURSOR_HAPI_MCP_SERVER_ID]).toEqual(prior);
        expect(after.mcpServers.other).toEqual({ command: 'echo', args: ['x'] });
    });
});
