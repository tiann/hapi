import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { discoverWorktreeFromDirectory } from './worktreeEnv';

function basePathOf(info: ReturnType<typeof discoverWorktreeFromDirectory>): string | undefined {
    return info && typeof info === 'object' ? info.basePath : undefined;
}

describe('discoverWorktreeFromDirectory', () => {
    const temps: string[] = [];
    const restoreEnv: Array<() => void> = [];

    afterEach(() => {
        for (const dir of temps.splice(0)) {
            try {
                rmSync(dir, { recursive: true, force: true });
            } catch {
                // best-effort cleanup
            }
        }
        for (const restore of restoreEnv.splice(0)) restore();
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
                ...process.env,
                GIT_AUTHOR_NAME: 'test',
                GIT_AUTHOR_EMAIL: 'test@example.com',
                GIT_COMMITTER_NAME: 'test',
                GIT_COMMITTER_EMAIL: 'test@example.com'
            }
        });
    }

    function initGitRepo(dir: string): void {
        git(dir, ['init', '-q']);
        writeFileSync(join(dir, 'README'), 'x\n');
        git(dir, ['add', 'README']);
        git(dir, ['commit', '-q', '-m', 'init']);
    }

    function setEnv(key: string, value: string): void {
        const original = process.env[key];
        process.env[key] = value;
        restoreEnv.push(() => {
            if (original === undefined) delete process.env[key];
            else process.env[key] = original;
        });
    }

    it('resolves basePath to the primary checkout for a plain (non-separated) linked worktree', () => {
        const repoRoot = tempDir('hapi-worktreeEnv-plain-repo-');
        initGitRepo(repoRoot);
        const worktreeDir = join(tempDir('hapi-worktreeEnv-plain-wt-'), 'feat');
        git(repoRoot, ['worktree', 'add', '-b', 'feat', worktreeDir]);

        const info = discoverWorktreeFromDirectory(worktreeDir);

        expect(basePathOf(info)).toBe(realpathSync(repoRoot));
    });

    it('reports \'indeterminate\' (not null, not a fallback value) when the main checkout\'s git directory is stored separately', () => {
        // git init --separate-git-dir moves the .git contents elsewhere.
        // dirname(gitCommonDir) would wrongly resolve to that storage
        // location's parent. `git worktree list` itself has nothing better
        // to offer here either — it has no recorded location for the *main*
        // worktree in this configuration, and reports the relocated git
        // directory in its place.
        //
        // This is distinct from `null` ("not a worktree at all"): `dir` here
        // IS confirmed to be a linked worktree, just one whose primary
        // location couldn't be established. A caller that treated this the
        // same as `null` and fell back to realpathing `dir` itself would get
        // a real, resolvable path — the linked checkout's own directory —
        // which silently never groups with the primary checkout it's
        // actually part of.
        const gitDataDir = tempDir('hapi-worktreeEnv-separate-gitdata-');
        const checkoutDir = tempDir('hapi-worktreeEnv-separate-checkout-');
        git(checkoutDir, ['init', '-q', `--separate-git-dir=${join(gitDataDir, 'repo.git')}`]);
        writeFileSync(join(checkoutDir, 'README'), 'x\n');
        git(checkoutDir, ['add', 'README']);
        git(checkoutDir, ['commit', '-q', '-m', 'init']);
        const worktreeDir = join(tempDir('hapi-worktreeEnv-separate-wt-'), 'feat');
        git(checkoutDir, ['worktree', 'add', '-b', 'feat', worktreeDir]);

        const info = discoverWorktreeFromDirectory(worktreeDir);

        expect(info).toBe('indeterminate');
    });

    it('does not collide two unrelated repos whose separated git directories share a parent', () => {
        // Both main checkouts use --separate-git-dir under the same parent.
        // Neither has a real primary-worktree answer available (see the
        // test above), so both must come back 'indeterminate' rather than
        // either one resolving to the shared parent — which would be a
        // false merge between two unrelated repositories, not just a missed
        // grouping.
        const sharedGitDataDir = tempDir('hapi-worktreeEnv-shared-gitdata-');
        const repoA = tempDir('hapi-worktreeEnv-repoA-');
        const repoB = tempDir('hapi-worktreeEnv-repoB-');
        git(repoA, ['init', '-q', `--separate-git-dir=${join(sharedGitDataDir, 'a.git')}`]);
        writeFileSync(join(repoA, 'README'), 'a\n');
        git(repoA, ['add', 'README']);
        git(repoA, ['commit', '-q', '-m', 'init']);
        git(repoB, ['init', '-q', `--separate-git-dir=${join(sharedGitDataDir, 'b.git')}`]);
        writeFileSync(join(repoB, 'README'), 'b\n');
        git(repoB, ['add', 'README']);
        git(repoB, ['commit', '-q', '-m', 'init']);
        const worktreeA = join(tempDir('hapi-worktreeEnv-wtA-'), 'feat');
        const worktreeB = join(tempDir('hapi-worktreeEnv-wtB-'), 'feat');
        git(repoA, ['worktree', 'add', '-b', 'feat', worktreeA]);
        git(repoB, ['worktree', 'add', '-b', 'feat', worktreeB]);

        const infoA = discoverWorktreeFromDirectory(worktreeA);
        const infoB = discoverWorktreeFromDirectory(worktreeB);

        expect(infoA).toBe('indeterminate');
        expect(infoB).toBe('indeterminate');
    });

    it('ignores inherited GIT_DIR/GIT_WORK_TREE pointing at an unrelated repo that physically contains the target', () => {
        // The target repo sits inside the unrelated repo's own directory
        // tree. Without stripping the inherited env, git would treat the
        // target as living inside the env-pinned unrelated repo instead of
        // discovering its own, separate identity from `dir` alone.
        const unrelatedRepo = tempDir('hapi-worktreeEnv-unrelated-');
        initGitRepo(unrelatedRepo);
        const targetRepo = join(unrelatedRepo, 'nested', 'target');
        mkdirSync(targetRepo, { recursive: true });
        initGitRepo(targetRepo);
        const worktreeDir = join(tempDir('hapi-worktreeEnv-nested-wt-'), 'feat');
        git(targetRepo, ['worktree', 'add', '-b', 'feat', worktreeDir]);

        setEnv('GIT_DIR', join(unrelatedRepo, '.git'));
        setEnv('GIT_WORK_TREE', unrelatedRepo);

        const info = discoverWorktreeFromDirectory(worktreeDir);

        expect(basePathOf(info)).toBe(realpathSync(targetRepo));
        expect(basePathOf(info)).not.toBe(realpathSync(unrelatedRepo));
    });

    it('returns null for a plain, non-worktree directory', () => {
        const repoRoot = tempDir('hapi-worktreeEnv-nonworktree-');
        initGitRepo(repoRoot);

        expect(discoverWorktreeFromDirectory(repoRoot)).toBeNull();
    });

    it('resolves the full primary checkout path even when it contains an embedded newline', () => {
        // Splitting porcelain output on '\n' (rather than NUL, with -z)
        // would truncate a path at an embedded newline. Constructing the
        // truncated prefix as its own real, existing, unrelated directory
        // proves the bug would be a silent wrong match, not a crash: the
        // truncated prefix happily passes realpath on its own.
        const container = tempDir('hapi-worktreeEnv-newline-container-');
        const prefixDir = join(container, 'app');
        mkdirSync(prefixDir, { recursive: true });
        const trickyRepoRoot = join(container, 'app\nv2');
        mkdirSync(trickyRepoRoot, { recursive: true });
        initGitRepo(trickyRepoRoot);
        const worktreeDir = join(tempDir('hapi-worktreeEnv-newline-wt-'), 'feat');
        git(trickyRepoRoot, ['worktree', 'add', '-b', 'feat', worktreeDir]);

        const info = discoverWorktreeFromDirectory(worktreeDir);

        expect(info === null || info === 'indeterminate').toBe(false);
        expect(basePathOf(info)).toBe(realpathSync(trickyRepoRoot));
        expect(basePathOf(info)).not.toBe(realpathSync(prefixDir));
    });
});
