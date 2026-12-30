import { describe, expect, it, vi } from 'vitest';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { AcpStdioTransport } from '@/agent/backends/acp/AcpStdioTransport';
import type { AgentMessage } from '@/agent/types';
import { cursorSpawnEnv } from '@/agent/agentLaunchCommand';
import {
    buildCursorAcpArgs,
    createCursorAcpBackend,
    CURSOR_ACP_REQUIRED_MESSAGE,
    cursorNativeWorktreeMetadata,
    resolveCursorNativeWorktreePath
} from './cursorAcpBackend';

function cursorAgentFixtureName(): string {
    if (process.platform !== 'win32') {
        return 'agent';
    }
    const match = (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD')
        .split(';')
        .map((entry) => entry.trim())
        .find((entry) => entry.toLowerCase() === '.cmd');
    return `agent${match ?? '.cmd'}`;
}

function withFakeCursorAgent<T>(run: (agentPath: string) => T): T {
    const binDir = mkdtempSync(join(tmpdir(), 'hapi-cursor-acp-agent-'));
    const previousPath = process.env.PATH;
    const previousOverride = process.env.HAPI_CURSOR_PATH;
    const windows = process.platform === 'win32';
    const agentPath = join(binDir, cursorAgentFixtureName());
    try {
        writeFileSync(agentPath, windows ? '@echo off\r\nexit /b 0\r\n' : '#!/bin/sh\nexit 0\n');
        if (!windows) {
            chmodSync(agentPath, 0o755);
        }
        delete process.env.HAPI_CURSOR_PATH;
        process.env.PATH = `${binDir}${delimiter}${previousPath ?? ''}`;
        return run(agentPath);
    } finally {
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
        if (previousOverride === undefined) delete process.env.HAPI_CURSOR_PATH;
        else process.env.HAPI_CURSOR_PATH = previousOverride;
        rmSync(binDir, { recursive: true, force: true });
    }
}

describe('createCursorAcpBackend', () => {
    it('uses agent acp command, not stream-json flags', () => {
        withFakeCursorAgent(() => {
            const backend = createCursorAcpBackend({ cwd: '/tmp' });
            const internal = backend as unknown as { transport: null; options?: unknown };
            // Backend stores args on the transport after initialize; inspect via build helper.
            expect(buildCursorAcpArgs({})).toEqual(['acp']);
            expect(CURSOR_ACP_REQUIRED_MESSAGE).toContain('agent help acp');
            expect(internal).toBeTruthy();
        });
    });

    it('spawns Cursor in the session workspace cwd', () => {
        withFakeCursorAgent(() => {
            const backend = createCursorAcpBackend({ cwd: '/tmp/session-workspace' });
            const internal = backend as unknown as { options?: { spawnCwd?: string } };
            // Source-mode HAPI runs with bun --cwd at the CLI project root. Cursor
            // still inherits the session workspace for project files; the binary
            // itself is resolved from the trusted launch cwd.
            expect(internal.options?.spawnCwd).toBe('/tmp/session-workspace');
        });
    });

    it('rewrites relative PATH entries against the trusted resolve cwd before spawning Cursor', () => {
        const trusted = mkdtempSync(join(tmpdir(), 'hapi-cursor-path-trusted-'));
        const previousPath = process.env.PATH;
        const previousResolveCwd = process.env.HAPI_CURSOR_RESOLVE_CWD;
        const previousOverride = process.env.HAPI_CURSOR_PATH;
        const windows = process.platform === 'win32';
        const agentPath = join(trusted, 'bin', cursorAgentFixtureName());
        try {
            mkdirSync(join(trusted, 'bin'), { recursive: true });
            writeFileSync(agentPath, windows ? '@echo off\r\nexit /b 0\r\n' : '#!/bin/sh\nexit 0\n');
            if (!windows) {
                chmodSync(agentPath, 0o755);
            }
            delete process.env.HAPI_CURSOR_PATH;
            process.env.HAPI_CURSOR_RESOLVE_CWD = trusted;
            process.env.PATH = `bin${delimiter}${previousPath ?? ''}`;
            const backend = createCursorAcpBackend({ cwd: '/tmp/session-workspace' });
            const internal = backend as unknown as { options?: { env?: Record<string, string>; spawnCwd?: string } };
            expect(internal.options?.spawnCwd).toBe('/tmp/session-workspace');
            expect(internal.options?.env?.PATH?.split(delimiter)[0]).toBe(join(trusted, 'bin'));
        } finally {
            if (previousPath === undefined) delete process.env.PATH;
            else process.env.PATH = previousPath;
            if (previousResolveCwd === undefined) delete process.env.HAPI_CURSOR_RESOLVE_CWD;
            else process.env.HAPI_CURSOR_RESOLVE_CWD = previousResolveCwd;
            if (previousOverride === undefined) delete process.env.HAPI_CURSOR_PATH;
            else process.env.HAPI_CURSOR_PATH = previousOverride;
            rmSync(trusted, { recursive: true, force: true });
        }
    });

    it('disables Windows cwd executable lookup for batch launchers without leaving the workspace', () => {
        const backendEnv = {
            PATH: 'C:\\Windows\\System32',
        };
        expect(cursorSpawnEnv('/opt/cursor/agent.cmd', backendEnv, 'win32')).toEqual({
            PATH: 'C:\\Windows\\System32',
            NoDefaultCurrentDirectoryInExePath: '1',
        });
        expect(cursorSpawnEnv('/opt/cursor/agent', backendEnv, 'linux')).toEqual(backendEnv);
    });

    it('launches the PATH-resolved Cursor binary instead of a bare agent command', () => {
        const binDir = mkdtempSync(join(tmpdir(), 'hapi-cursor-abs-agent-'));
        const previousPath = process.env.PATH;
        const windows = process.platform === 'win32';
        const agentPath = join(binDir, cursorAgentFixtureName());
        try {
            writeFileSync(agentPath, windows ? '@echo off\r\nexit /b 0\r\n' : '#!/bin/sh\nexit 0\n');
            if (!windows) {
                chmodSync(agentPath, 0o755);
            }
            process.env.PATH = `${binDir}${delimiter}${previousPath ?? ''}`;
            const backend = createCursorAcpBackend({ cwd: '/tmp/session-workspace' });
            const internal = backend as unknown as { options?: { command?: string; spawnCwd?: string } };
            expect(internal.options?.command).toBe(agentPath);
            expect(internal.options?.spawnCwd).toBe('/tmp/session-workspace');
        } finally {
            if (previousPath === undefined) delete process.env.PATH;
            else process.env.PATH = previousPath;
            rmSync(binDir, { recursive: true, force: true });
        }
    });

    it('resolves a relative PATH Cursor binary from the trusted launch cwd, not the workspace', () => {
        const trusted = mkdtempSync(join(tmpdir(), 'hapi-cursor-trusted-cwd-'));
        const workspace = mkdtempSync(join(tmpdir(), 'hapi-cursor-workspace-cwd-'));
        const previousPath = process.env.PATH;
        const previousResolveCwd = process.env.HAPI_CURSOR_RESOLVE_CWD;
        const windows = process.platform === 'win32';
        const trustedAgent = join(trusted, 'bin', cursorAgentFixtureName());
        const workspaceAgent = join(workspace, 'bin', cursorAgentFixtureName());
        try {
            mkdirSync(join(trusted, 'bin'), { recursive: true });
            mkdirSync(join(workspace, 'bin'), { recursive: true });
            writeFileSync(trustedAgent, windows ? '@echo off\r\nexit /b 0\r\n' : '#!/bin/sh\nexit 0\n');
            writeFileSync(workspaceAgent, windows ? '@echo off\r\nexit /b 0\r\n' : '#!/bin/sh\nexit 0\n');
            if (!windows) {
                chmodSync(trustedAgent, 0o755);
                chmodSync(workspaceAgent, 0o755);
            }
            process.env.PATH = `bin${delimiter}${previousPath ?? ''}`;
            process.env.HAPI_CURSOR_RESOLVE_CWD = trusted;
            const backend = createCursorAcpBackend({ cwd: workspace });
            const internal = backend as unknown as { options?: { command?: string; spawnCwd?: string } };
            expect(internal.options?.command).toBe(trustedAgent);
            expect(internal.options?.spawnCwd).toBe(workspace);
        } finally {
            if (previousPath === undefined) delete process.env.PATH;
            else process.env.PATH = previousPath;
            if (previousResolveCwd === undefined) delete process.env.HAPI_CURSOR_RESOLVE_CWD;
            else process.env.HAPI_CURSOR_RESOLVE_CWD = previousResolveCwd;
            rmSync(trusted, { recursive: true, force: true });
            rmSync(workspace, { recursive: true, force: true });
        }
    });

    it('does not construct a backend when trusted Cursor resolution fails', () => {
        const previousPath = process.env.PATH;
        const previousOverride = process.env.HAPI_CURSOR_PATH;
        try {
            process.env.PATH = '';
            delete process.env.HAPI_CURSOR_PATH;
            expect(() => createCursorAcpBackend({ cwd: '/tmp/session-workspace' })).toThrow(
                /Cursor Agent CLI could not be resolved|HAPI_CURSOR_PATH must be an absolute path/
            );
        } finally {
            if (previousPath === undefined) delete process.env.PATH;
            else process.env.PATH = previousPath;
            if (previousOverride === undefined) delete process.env.HAPI_CURSOR_PATH;
            else process.env.HAPI_CURSOR_PATH = previousOverride;
        }
    });

    it('does not construct a backend for a relative HAPI_CURSOR_PATH', () => {
        const previousOverride = process.env.HAPI_CURSOR_PATH;
        try {
            process.env.HAPI_CURSOR_PATH = 'bin/agent';
            expect(() => createCursorAcpBackend({ cwd: '/tmp/session-workspace' })).toThrow(
                'HAPI_CURSOR_PATH must be an absolute path'
            );
        } finally {
            if (previousOverride === undefined) delete process.env.HAPI_CURSOR_PATH;
            else process.env.HAPI_CURSOR_PATH = previousOverride;
        }
    });

    it('reports the command fixed at construction time to onBeforeSpawn, not a fresh ambient resolve', () => {
        // Dimension: distinct from an in-place upgrade of the SAME wrapper
        // path (covered elsewhere) -- here PATH is pointed at an entirely
        // DIFFERENT install between construction and onBeforeSpawn firing,
        // simulating "another Cursor appears earlier on PATH while this
        // launch is queued behind the agent-cli spawn lease". The actual
        // spawn always uses the command fixed at construction time
        // (AcpStdioTransport.create reads options.command once); onBeforeSpawn
        // must report THAT command, not whatever PATH resolves to by the
        // time it fires, or the published catalog would be attributed to an
        // executable that was never actually spawned.
        withFakeCursorAgent((agentPath) => {
            let reported: { command: string; cursorConfigDir: string; cursorSelector: string | null } | undefined;
            const backend = createCursorAcpBackend({
                cwd: '/tmp/session-workspace',
                onBeforeSpawn: (identity) => {
                    reported = identity;
                }
            });
            const internal = backend as unknown as {
                options?: { command?: string; onBeforeSpawn?: () => void };
            };
            const fixedCommand = internal.options?.command;
            expect(fixedCommand).toBe(agentPath);

            const otherDir = mkdtempSync(join(tmpdir(), 'hapi-cursor-acp-agent-other-'));
            const otherAgentPath = join(otherDir, cursorAgentFixtureName());
            try {
                writeFileSync(
                    otherAgentPath,
                    process.platform === 'win32' ? '@echo off\r\nexit /b 0\r\n' : '#!/bin/sh\nexit 0\n'
                );
                if (process.platform !== 'win32') {
                    chmodSync(otherAgentPath, 0o755);
                }
                process.env.PATH = `${otherDir}${delimiter}${process.env.PATH ?? ''}`;
                expect(internal.options?.command).toBe(fixedCommand);

                internal.options?.onBeforeSpawn?.();

                expect(reported?.command).toBe(fixedCommand);
                expect(reported?.command).not.toBe(otherAgentPath);
            } finally {
                rmSync(otherDir, { recursive: true, force: true });
            }
        });
    });

    it('exports the resolved Cursor profile to the ACP child when only the HAPI alias is set', () => {
        const custom = mkdtempSync(join(tmpdir(), 'hapi-cursor-alias-profile-'));
        const previousNative = process.env.CURSOR_CONFIG_DIR;
        const previousAlias = process.env.HAPI_CURSOR_MCP_CONFIG_DIR;
        try {
            delete process.env.CURSOR_CONFIG_DIR;
            process.env.HAPI_CURSOR_MCP_CONFIG_DIR = custom;
            withFakeCursorAgent(() => {
                const backend = createCursorAcpBackend({ cwd: '/tmp/session-workspace' });
                const internal = backend as unknown as { options?: { env?: Record<string, string> } };
                expect(internal.options?.env?.CURSOR_CONFIG_DIR).toBe(custom);
            });
        } finally {
            if (previousNative === undefined) delete process.env.CURSOR_CONFIG_DIR;
            else process.env.CURSOR_CONFIG_DIR = previousNative;
            if (previousAlias === undefined) delete process.env.HAPI_CURSOR_MCP_CONFIG_DIR;
            else process.env.HAPI_CURSOR_MCP_CONFIG_DIR = previousAlias;
            rmSync(custom, { recursive: true, force: true });
        }
    });

    it('exports an absolute Cursor profile relative to the session workspace, not the runner process cwd', () => {
        // captureCursorCatalogOriginIdentity({ cwd: session.path }) stamps
        // origin via getCursorCatalogProfileDir({ cwd: session.path })
        // directly, immediately before every createCursorAcpBackend call --
        // this backend must resolve a relative CURSOR_CONFIG_DIR the same
        // way (against opts.cwd), or the launcher's captured origin and the
        // ACP child it actually connects would disagree on profile whenever
        // this process's own cwd differs from the session workspace.
        const previousNative = process.env.CURSOR_CONFIG_DIR;
        const previousCwd = process.cwd();
        const runnerCwd = mkdtempSync(join(tmpdir(), 'hapi-cursor-rel-profile-runner-'));
        const workspace = mkdtempSync(join(tmpdir(), 'hapi-cursor-rel-profile-workspace-'));
        try {
            mkdirSync(join(runnerCwd, 'cursor-home'), { recursive: true });
            mkdirSync(join(workspace, 'cursor-home'), { recursive: true });
            process.chdir(runnerCwd);
            process.env.CURSOR_CONFIG_DIR = 'cursor-home';
            withFakeCursorAgent(() => {
                const backend = createCursorAcpBackend({ cwd: workspace });
                const internal = backend as unknown as { options?: { env?: Record<string, string> } };
                expect(internal.options?.env?.CURSOR_CONFIG_DIR).toBe(join(workspace, 'cursor-home'));
            });
        } finally {
            process.chdir(previousCwd);
            if (previousNative === undefined) delete process.env.CURSOR_CONFIG_DIR;
            else process.env.CURSOR_CONFIG_DIR = previousNative;
            rmSync(runnerCwd, { recursive: true, force: true });
            rmSync(workspace, { recursive: true, force: true });
        }
    });

    it('ignores HAPI_INVOKED_CWD when resolving a relative Cursor profile, using the session workspace instead', () => {
        // HAPI_INVOKED_CWD governs THIS process's own request handling
        // (listCursorModels' requestedProfile); it has no bearing on a
        // backend being spawned for session.path, which can be a different
        // session's workspace entirely. If this ever got resolved via
        // getInvokedCwd() instead of opts.cwd, the launcher's own
        // captureCursorCatalogOriginIdentity({ cwd: session.path }) would
        // disagree with the profile this backend actually connects under.
        const previousNative = process.env.CURSOR_CONFIG_DIR;
        const previousInvokedCwd = process.env.HAPI_INVOKED_CWD;
        const invokedCwd = mkdtempSync(join(tmpdir(), 'hapi-cursor-rel-profile-invoked-'));
        const workspace = mkdtempSync(join(tmpdir(), 'hapi-cursor-rel-profile-workspace-'));
        try {
            mkdirSync(join(invokedCwd, 'cursor-home'), { recursive: true });
            mkdirSync(join(workspace, 'cursor-home'), { recursive: true });
            process.env.HAPI_INVOKED_CWD = invokedCwd;
            process.env.CURSOR_CONFIG_DIR = 'cursor-home';
            withFakeCursorAgent(() => {
                const backend = createCursorAcpBackend({ cwd: workspace });
                const internal = backend as unknown as { options?: { env?: Record<string, string> } };
                expect(internal.options?.env?.CURSOR_CONFIG_DIR).toBe(join(workspace, 'cursor-home'));
            });
        } finally {
            if (previousNative === undefined) delete process.env.CURSOR_CONFIG_DIR;
            else process.env.CURSOR_CONFIG_DIR = previousNative;
            if (previousInvokedCwd === undefined) delete process.env.HAPI_INVOKED_CWD;
            else process.env.HAPI_INVOKED_CWD = previousInvokedCwd;
            rmSync(invokedCwd, { recursive: true, force: true });
            rmSync(workspace, { recursive: true, force: true });
        }
    });

    it('keeps a spaced Cursor install path as a single launch command', () => {
        const binDir = mkdtempSync(join(tmpdir(), 'hapi cursor spaced bin-'));
        const previousPath = process.env.PATH;
        const windows = process.platform === 'win32';
        const agentPath = join(binDir, cursorAgentFixtureName());
        try {
            writeFileSync(agentPath, windows ? '@echo off\r\nexit /b 0\r\n' : '#!/bin/sh\nexit 0\n');
            if (!windows) {
                chmodSync(agentPath, 0o755);
            }
            process.env.PATH = `${binDir}${delimiter}${previousPath ?? ''}`;
            const backend = createCursorAcpBackend({ cwd: '/tmp/session-workspace' });
            const internal = backend as unknown as { options?: { command?: string } };
            expect(internal.options?.command).toBe(agentPath);
            expect(internal.options?.command).toContain(' ');
        } finally {
            if (previousPath === undefined) delete process.env.PATH;
            else process.env.PATH = previousPath;
            rmSync(binDir, { recursive: true, force: true });
        }
    });

    it('passes --model before acp when a concrete model is requested', () => {
        expect(
            buildCursorAcpArgs({
                model: 'composer-2.5[fast=true]'
            })
        ).toEqual([
            '--model',
            'composer-2.5[fast=true]',
            'acp'
        ]);
    });

    it('pins CLI auto with --model auto', () => {
        expect(buildCursorAcpArgs({ model: 'auto' })).toEqual(['--model', 'auto', 'acp']);
        expect(buildCursorAcpArgs({ model: 'default[]' })).toEqual(['--model', 'auto', 'acp']);
    });

    it('omits --model when spawn model is unset', () => {
        expect(buildCursorAcpArgs({ model: null })).toEqual(['acp']);
        expect(buildCursorAcpArgs({})).toEqual(['acp']);
    });

    it('adds --auto-review, --worktree, and --add-dir before acp', () => {
        expect(
            buildCursorAcpArgs({
                autoReview: true,
                worktree: 'feature-x',
                addDirs: ['/tmp/a', ' /tmp/b '],
                model: 'composer-2.5'
            })
        ).toEqual([
            '--auto-review',
            '--worktree',
            'feature-x',
            '--add-dir',
            '/tmp/a',
            '--add-dir',
            '/tmp/b',
            '--model',
            'composer-2.5',
            'acp'
        ]);
    });

    it('emits bare --worktree when name is omitted', () => {
        expect(buildCursorAcpArgs({ worktree: true })).toEqual(['--worktree', 'acp']);
        expect(buildCursorAcpArgs({ worktree: '' })).toEqual(['--worktree', 'acp']);
        // An unsafe name never reaches Cursor (or a Windows shell).
        expect(buildCursorAcpArgs({ worktree: '../x' })).toEqual(['--worktree', 'acp']);
        expect(buildCursorAcpArgs({ worktree: 'a&calc' })).toEqual(['--worktree', 'acp']);
        expect(buildCursorAcpArgs({ worktree: ' feature-x ' })).toEqual(['--worktree', 'feature-x', 'acp']);
    });
});

describe('resolveCursorNativeWorktreePath', () => {
    it('matches ~/.cursor/worktrees/<repo>/<name>', () => {
        expect(resolveCursorNativeWorktreePath('/home/u/proj/hapi', 'feature-x')).toBe(
            join(homedir(), '.cursor', 'worktrees', 'hapi', 'feature-x')
        );
    });
});

describe('cursorNativeWorktreeMetadata', () => {
    it('describes a named worktree and ignores unnamed or disabled ones', () => {
        expect(cursorNativeWorktreeMetadata('/srv/repo', 'hapi-abc123')).toMatchObject({
            basePath: '/srv/repo', name: 'hapi-abc123', cursorNative: true, worktreePath: resolveCursorNativeWorktreePath('/srv/repo', 'hapi-abc123')
        })
        expect(cursorNativeWorktreeMetadata('/srv/repo', true)).toBeNull()
        expect(cursorNativeWorktreeMetadata('/srv/repo', undefined)).toBeNull()
        expect(cursorNativeWorktreeMetadata('/srv/repo', '../x')).toBeNull()
    })
})

it('preserves overlapping, repeated and newline text in Cursor ACP deltas', async () => {
    const sessionId = 'cursor-replay';
    let notify: Parameters<AcpStdioTransport['onNotification']>[0] = null;
    const transport = {
        onNotification: (handler: typeof notify) => { notify = handler; },
        onStderrError: vi.fn(),
        registerRequestHandler: vi.fn(),
        close: vi.fn(async () => true),
        sendRequest: vi.fn(async (method: string) => {
            switch (method) {
                case 'initialize':
                    return { protocolVersion: 1, agentCapabilities: {} };
                case 'session/new':
                    return { sessionId };
                case 'session/prompt':
                    for (const text of ['hel', 'lo', '300', '0', '\n', '\n', 'after blank line']) {
                        notify?.('session/update', {
                            sessionId,
                            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }
                        });
                    }
                    return { stopReason: 'end_turn' };
                default:
                    throw new Error(`Unexpected ACP request: ${method}`);
            }
        })
    };
    const createTransport = vi.spyOn(AcpStdioTransport, 'create')
        .mockResolvedValueOnce(transport as unknown as AcpStdioTransport);
    // createCursorAcpBackend resolves the Cursor executable synchronously at
    // construction, before AcpStdioTransport.create (mocked above) is ever
    // reached -- on a clean CI runner with no real Cursor install on PATH,
    // construction itself throws. The fake executable only needs to exist
    // for this one synchronous call; the mocked transport handles everything
    // the backend actually spawns.
    // createCursorAcpBackend resolves the Cursor executable synchronously at
    // construction, before AcpStdioTransport.create (mocked above) is ever
    // reached -- on a clean CI runner with no real Cursor install on PATH,
    // construction itself throws. The fake executable only needs to exist
    // for this one synchronous call; the mocked transport handles everything
    // the backend actually spawns.
    const backend = withFakeCursorAgent(() => createCursorAcpBackend({ cwd: process.cwd() }));
    const messages: AgentMessage[] = [];
    try {
        await backend.initialize();
        const id = await backend.newSession({ cwd: process.cwd(), mcpServers: [] });
        await backend.prompt(id, [{ type: 'text', text: 'Repeat the sample with a blank line.' }], (msg) => messages.push(msg));
        const text = messages.flatMap((msg) => msg.type === 'text' && !msg.live ? [msg.text] : []).join('');
        expect(text).toBe('hello3000\n\nafter blank line');
    } finally {
        createTransport.mockRestore();
        await backend.disconnect();
    }
});
