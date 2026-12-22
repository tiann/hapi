import { describe, expect, it } from 'vitest';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import {
    buildCursorAcpArgs,
    createCursorAcpBackend,
    CURSOR_ACP_REQUIRED_MESSAGE,
    resolveCursorNativeWorktreePath
} from './cursorAcpBackend';

describe('createCursorAcpBackend', () => {
    it('uses agent acp command, not stream-json flags', () => {
        const backend = createCursorAcpBackend({ cwd: '/tmp' });
        const internal = backend as unknown as { transport: null; options?: unknown };
        // Backend stores args on the transport after initialize; inspect via build helper.
        expect(buildCursorAcpArgs({})).toEqual(['acp']);
        expect(CURSOR_ACP_REQUIRED_MESSAGE).toContain('agent help acp');
        expect(internal).toBeTruthy();
    });

    it('spawns Cursor in the session workspace cwd', () => {
        const backend = createCursorAcpBackend({ cwd: '/tmp/session-workspace' });
        const internal = backend as unknown as { options?: { spawnCwd?: string } };
        // Source-mode HAPI runs with bun --cwd at the CLI project root. Cursor
        // must still inherit the session workspace so PATH lookup matches
        // catalog identity and spawn preflight.
        expect(internal.options?.spawnCwd).toBe('/tmp/session-workspace');
    });

    it('launches the PATH-resolved Cursor binary instead of a bare agent command', () => {
        const binDir = mkdtempSync(join(tmpdir(), 'hapi-cursor-abs-agent-'));
        const previousPath = process.env.PATH;
        const windows = process.platform === 'win32';
        const agentPath = join(binDir, windows ? 'agent.cmd' : 'agent');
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
    });
});

describe('resolveCursorNativeWorktreePath', () => {
    it('matches ~/.cursor/worktrees/<repo>/<name>', () => {
        expect(resolveCursorNativeWorktreePath('/home/u/proj/hapi', 'feature-x')).toBe(
            join(homedir(), '.cursor', 'worktrees', 'hapi', 'feature-x')
        );
    });
});
