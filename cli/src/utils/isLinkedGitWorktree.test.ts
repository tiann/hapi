import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isLinkedGitWorktree } from './isLinkedGitWorktree';
import { minimalGitEnv } from './worktreeEnv';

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

    // Deliberately not `...process.env`, and deliberately not `gitEnv()`
    // (the shared production helper from #3058/#2993 that deny-lists just
    // the git-repository-local variables out of the real environment): a
    // fixture needs the opposite shape. `gitEnv()` must preserve everything
    // else, because production needs the operator's actual environment;
    // this test must preserve nothing, because a test that depends on the
    // developer's own ambient git config, PATH quirks, or anything else
    // nobody enumerated is not hermetic. `minimalGitEnv()` is the allow-list
    // built for exactly that — only what git needs, nothing inherited. See
    // cli/src/agent/sessionFactory.test.ts's `git()` helper for the direct
    // repro that motivated reusing it here rather than a hand-rolled subset.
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
