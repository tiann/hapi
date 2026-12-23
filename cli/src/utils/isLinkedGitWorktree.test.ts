import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { gitEnv } from './git';
import { isLinkedGitWorktree } from './isLinkedGitWorktree';

describe('isLinkedGitWorktree', () => {
    const temps: string[] = [];

    afterEach(() => {
        vi.unstubAllEnvs();
        for (const dir of temps.splice(0)) {
            try {
                rmSync(dir, { recursive: true, force: true });
            } catch {
                // best-effort cleanup
            }
        }
    });

    function tempDir(prefix: string): string {
        const dir = mkdtempSync(join(tmpdir(), prefix));
        temps.push(dir);
        return dir;
    }

    function git(cwd: string, args: string[]): void {
        execFileSync('git', args, {
            cwd,
            stdio: ['ignore', 'ignore', 'pipe'],
            env: {
                ...gitEnv(),
                GIT_AUTHOR_NAME: 'test',
                GIT_AUTHOR_EMAIL: 'test@example.com',
                GIT_COMMITTER_NAME: 'test',
                GIT_COMMITTER_EMAIL: 'test@example.com'
            }
        });
    }

    it('returns false for a primary working tree', () => {
        const repo = tempDir('hapi-primary-');
        git(repo, ['init']);
        writeFileSync(join(repo, 'README'), 'x\n');
        git(repo, ['add', 'README']);
        git(repo, ['commit', '-m', 'init']);

        expect(isLinkedGitWorktree(repo)).toBe(false);
    });

    it('returns true for a linked git worktree', () => {
        const repo = tempDir('hapi-linked-main-');
        git(repo, ['init']);
        writeFileSync(join(repo, 'README'), 'x\n');
        git(repo, ['add', 'README']);
        git(repo, ['commit', '-m', 'init']);

        const linked = join(tempDir('hapi-linked-wt-'), 'feature');
        git(repo, ['worktree', 'add', '-b', 'feature', linked]);

        expect(isLinkedGitWorktree(linked)).toBe(true);
        expect(isLinkedGitWorktree(repo)).toBe(false);
    });

    it('ignores GIT_DIR and GIT_COMMON_DIR pointing at another repository', () => {
        const repo = tempDir('hapi-ambient-main-');
        git(repo, ['init']);
        git(repo, ['commit', '--allow-empty', '-m', 'init']);
        const linked = join(tempDir('hapi-ambient-wt-'), 'feature');
        git(repo, ['worktree', 'add', '-b', 'feature', linked]);
        const other = tempDir('hapi-ambient-other-');
        git(other, ['init']);

        vi.stubEnv('GIT_DIR', join(other, '.git'));
        expect(isLinkedGitWorktree(linked)).toBe(true);

        vi.unstubAllEnvs();
        vi.stubEnv('GIT_COMMON_DIR', join(other, '.git'));
        expect(isLinkedGitWorktree(repo)).toBe(false);
    });

    it('returns false for a non-git directory', () => {
        const dir = tempDir('hapi-nongit-');
        expect(isLinkedGitWorktree(dir)).toBe(false);
    });
});
