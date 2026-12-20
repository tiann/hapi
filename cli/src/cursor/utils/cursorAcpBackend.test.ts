import { describe, expect, it } from 'vitest';
import {
    buildCursorAcpArgs,
    createCursorAcpBackend,
    CURSOR_ACP_REQUIRED_MESSAGE,
    resolveCursorNativeWorktreePath
} from './cursorAcpBackend';
import { homedir } from 'node:os';
import { join } from 'node:path';

describe('createCursorAcpBackend', () => {
    it('uses agent acp command, not stream-json flags', () => {
        const backend = createCursorAcpBackend({ cwd: '/tmp' });
        const internal = backend as unknown as { transport: null; options?: unknown };
        // Backend stores args on the transport after initialize; inspect via build helper.
        expect(buildCursorAcpArgs({ cwd: '/tmp' })).toEqual(['--trust', '--workspace', '/tmp', 'acp']);
        expect(CURSOR_ACP_REQUIRED_MESSAGE).toContain('agent help acp');
        expect(internal).toBeTruthy();
    });

    it('passes --trust --workspace before any other flags, then acp last', () => {
        expect(buildCursorAcpArgs({ cwd: '/tmp/proj' })).toEqual([
            '--trust',
            '--workspace',
            '/tmp/proj',
            'acp'
        ]);
    });

    it('passes --model before acp when a concrete model is requested', () => {
        expect(
            buildCursorAcpArgs({
                cwd: '/tmp',
                model: 'composer-2.5[fast=true]'
            })
        ).toEqual([
            '--trust',
            '--workspace',
            '/tmp',
            '--model',
            'composer-2.5[fast=true]',
            'acp'
        ]);
    });

    it('pins CLI auto with --model auto', () => {
        expect(buildCursorAcpArgs({ cwd: '/tmp', model: 'auto' })).toEqual([
            '--trust',
            '--workspace',
            '/tmp',
            '--model',
            'auto',
            'acp'
        ]);
        expect(buildCursorAcpArgs({ cwd: '/tmp', model: 'default[]' })).toEqual([
            '--trust',
            '--workspace',
            '/tmp',
            '--model',
            'auto',
            'acp'
        ]);
    });

    it('omits --model when spawn model is unset', () => {
        expect(buildCursorAcpArgs({ cwd: '/tmp', model: null })).toEqual(['--trust', '--workspace', '/tmp', 'acp']);
        expect(buildCursorAcpArgs({ cwd: '/tmp' })).toEqual(['--trust', '--workspace', '/tmp', 'acp']);
    });

    it('adds --auto-review, --worktree, and --add-dir after --trust/--workspace, before acp', () => {
        expect(
            buildCursorAcpArgs({
                cwd: '/tmp',
                autoReview: true,
                worktree: 'feature-x',
                addDirs: ['/tmp/a', ' /tmp/b '],
                model: 'composer-2.5'
            })
        ).toEqual([
            '--trust',
            '--workspace',
            '/tmp',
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
        expect(buildCursorAcpArgs({ cwd: '/tmp', worktree: true })).toEqual(['--trust', '--workspace', '/tmp', '--worktree', 'acp']);
        expect(buildCursorAcpArgs({ cwd: '/tmp', worktree: '' })).toEqual(['--trust', '--workspace', '/tmp', '--worktree', 'acp']);
    });
});

describe('resolveCursorNativeWorktreePath', () => {
    it('matches ~/.cursor/worktrees/<repo>/<name>', () => {
        expect(resolveCursorNativeWorktreePath('/home/u/proj/hapi', 'feature-x')).toBe(
            join(homedir(), '.cursor', 'worktrees', 'hapi', 'feature-x')
        );
    });
});
