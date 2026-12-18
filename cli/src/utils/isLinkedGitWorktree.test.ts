import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { isLinkedGitWorktree } from './isLinkedGitWorktree';
import { minimalGitEnv } from './worktreeEnv';

describe('isLinkedGitWorktree', () => {
    const temps: string[] = [];

    afterEach(() => {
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

    // Deliberately not `...process.env`: an ambient GIT_DIR/GIT_WORK_TREE
    // would redirect these calls into a real repository instead of the
    // test's own tempdir. See cli/src/agent/sessionFactory.test.ts's `git()`
    // helper for the direct repro that motivated this allowlist — reuses
    // the same exported `minimalGitEnv()` rather than a hand-rolled subset.
    // GIT_CONFIG_GLOBAL/SYSTEM forced to /dev/null (minimalGitEnv() would
    // otherwise forward whatever's ambiently set) so this fixture's own
    // setup doesn't depend on the machine's real git config; the actual
    // isLinkedGitWorktree() call under test is unaffected.
    function git(cwd: string, args: string[]): void {
        execFileSync('git', args, {
            cwd,
            stdio: ['ignore', 'ignore', 'pipe'],
            env: {
                ...minimalGitEnv(),
                GIT_CONFIG_GLOBAL: '/dev/null',
                GIT_CONFIG_SYSTEM: '/dev/null',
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

    it('returns false for a non-git directory', () => {
        const dir = tempDir('hapi-nongit-');
        expect(isLinkedGitWorktree(dir)).toBe(false);
    });
});
