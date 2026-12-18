import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { discoverGitCommonDir } from './worktreeEnv';

describe('discoverGitCommonDir', () => {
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

    it('resolves the primary checkout and a linked worktree of it to the identical key — the actual cross-category case #2978 reported', () => {
        // The earlier (rejected) design branched on "is this directory a
        // linked worktree": a linked worktree used git-common-dir as its
        // basis, while a plain, non-worktree directory fell back to
        // realpathing itself — one path segment short of the worktree
        // case's answer. That passed every fixture that compared
        // worktree-with-worktree or plain-with-plain, and never caught that
        // it left a *primary checkout* and a *linked worktree of the same
        // repo* with two different keys — which is exactly the shape of
        // the originally reported bug (one session with no worktree
        // metadata, one a linked worktree). This test deliberately spans
        // that boundary rather than sampling within one side of it.
        const repoRoot = tempDir('hapi-worktreeEnv-cross-repo-');
        initGitRepo(repoRoot);
        const worktreeDir = join(tempDir('hapi-worktreeEnv-cross-wt-'), 'feat');
        git(repoRoot, ['worktree', 'add', '-b', 'feat', worktreeDir]);

        const primaryKey = discoverGitCommonDir(repoRoot);
        const worktreeKey = discoverGitCommonDir(worktreeDir);

        expect(primaryKey).not.toBeNull();
        expect(primaryKey).toBe(worktreeKey);
        expect(primaryKey).toBe(realpathSync(join(repoRoot, '.git')));
    });

    it('resolves the primary checkout and a linked worktree to the identical key when the git directory is relocated', () => {
        // git init --separate-git-dir moves the .git contents elsewhere.
        // git-common-dir is unaffected by the relocation — querying it from
        // the primary checkout or from a linked worktree returns the same
        // value either way, which is the property this whole mechanism
        // relies on instead of trying to locate or infer a working directory.
        const gitDataDir = tempDir('hapi-worktreeEnv-separate-gitdata-');
        const checkoutDir = tempDir('hapi-worktreeEnv-separate-checkout-');
        const relocatedGitDir = join(gitDataDir, 'repo.git');
        git(checkoutDir, ['init', '-q', `--separate-git-dir=${relocatedGitDir}`]);
        writeFileSync(join(checkoutDir, 'README'), 'x\n');
        git(checkoutDir, ['add', 'README']);
        git(checkoutDir, ['commit', '-q', '-m', 'init']);
        const worktreeDir = join(tempDir('hapi-worktreeEnv-separate-wt-'), 'feat');
        git(checkoutDir, ['worktree', 'add', '-b', 'feat', worktreeDir]);

        const primaryKey = discoverGitCommonDir(checkoutDir);
        const worktreeKey = discoverGitCommonDir(worktreeDir);

        expect(primaryKey).not.toBeNull();
        expect(primaryKey).toBe(worktreeKey);
        expect(primaryKey).toBe(realpathSync(relocatedGitDir));
    });

    it('does not misidentify a relocated git directory literally named .git as the checkout itself', () => {
        // Git infers a primary worktree's location from its git directory
        // in some tooling by stripping a trailing ".git" suffix — a
        // heuristic that misfires when the *relocated* git directory
        // happens to be named literally ".git" (storage/app/.git), making
        // "storage/app" look like a plausible checkout even though it has
        // no relationship to the real one. This mechanism never performs
        // that inference at all (no git worktree list, no suffix-stripping)
        // — it only ever trusts git-common-dir verbatim — so there is
        // nothing here to misidentify.
        const storageDir = tempDir('hapi-worktreeEnv-dotgitname-storage-');
        const checkoutDir = tempDir('hapi-worktreeEnv-dotgitname-checkout-');
        const relocatedGitDir = join(storageDir, '.git');
        git(checkoutDir, ['init', '-q', `--separate-git-dir=${relocatedGitDir}`]);
        writeFileSync(join(checkoutDir, 'README'), 'x\n');
        git(checkoutDir, ['add', 'README']);
        git(checkoutDir, ['commit', '-q', '-m', 'init']);
        const worktreeDir = join(tempDir('hapi-worktreeEnv-dotgitname-wt-'), 'feat');
        git(checkoutDir, ['worktree', 'add', '-b', 'feat', worktreeDir]);

        const primaryKey = discoverGitCommonDir(checkoutDir);
        const worktreeKey = discoverGitCommonDir(worktreeDir);

        expect(primaryKey).toBe(realpathSync(relocatedGitDir));
        expect(primaryKey).toBe(worktreeKey);
        expect(primaryKey).not.toBe(realpathSync(storageDir));
    });

    // A directory name ending in a space is valid on POSIX, but native
    // Windows path APIs silently strip trailing spaces (and dots) from
    // path components for legacy DOS compatibility unless the caller
    // opts in to the \\?\ extended-length prefix — which mkdirSync/git
    // here don't. On native Windows this fixture's premise (two distinct
    // real directories, "repo.git " and "repo.git") doesn't hold: both
    // collapse to the same path, so skip rather than assert on a platform
    // where the setup itself can't express the case being tested.
    it.skipIf(process.platform === 'win32')('preserves a trailing space in a relocated git directory name', () => {
        // A directory name ending in a space is valid on POSIX. Blanket
        // `.trim()`-ing git subprocess output (rather than stripping only
        // the trailing record terminator) would silently truncate it —
        // and the truncated prefix can be a real, existing, unrelated
        // directory, a silent wrong match rather than a parse failure.
        const gitDataDir = tempDir('hapi-worktreeEnv-trailingspace-gitdata-');
        const checkoutDir = tempDir('hapi-worktreeEnv-trailingspace-checkout-');
        const relocatedGitDirWithSpace = join(gitDataDir, 'repo.git ');
        const truncatedPrefix = join(gitDataDir, 'repo.git');
        mkdirSync(truncatedPrefix, { recursive: true });
        git(checkoutDir, ['init', '-q', `--separate-git-dir=${relocatedGitDirWithSpace}`]);
        writeFileSync(join(checkoutDir, 'README'), 'x\n');
        git(checkoutDir, ['add', 'README']);
        git(checkoutDir, ['commit', '-q', '-m', 'init']);

        const key = discoverGitCommonDir(checkoutDir);

        expect(key).toBe(realpathSync(relocatedGitDirWithSpace));
        expect(key).not.toBe(realpathSync(truncatedPrefix));
    });

    it.skipIf(process.platform === 'win32')('preserves a trailing carriage return in git-common-dir output', () => {
        // A directory name ending in a literal carriage return is valid on
        // POSIX, and git's plumbing commands always terminate their own
        // output with a bare LF on every platform — never CRLF —
        // specifically so scripts can parse it predictably. So a `\r`
        // immediately before that final `\n` can only be a real character
        // from the path itself; consuming an optional leading `\r` as if it
        // might be git's own line ending (rather than stripping just the
        // bare `\n`) would truncate the path into a different, real,
        // existing, unrelated directory — the same risk the trailing-space
        // test above covers, one character class over.
        //
        // Not constructed via `--separate-git-dir`: tried that first, and
        // found git's own `.git` pointer-file reader strips a trailing `\r`
        // from the *value* it reads back (treating it as a CRLF artifact of
        // the pointer file's own line ending), so that specific mechanism
        // can never actually deliver a `\r`-terminated path to rev-parse's
        // stdout in the first place — confirmed by direct repro before
        // writing this test. A fake `git` on PATH exercises the actual
        // claim (this code's own output-handling for a byte sequence git's
        // stdout could emit) without depending on which git subcommand, if
        // any, can really produce it end-to-end today.
        const realGitPath = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
        const gitDataDir = tempDir('hapi-worktreeEnv-trailingcr-gitdata-');
        const realDirWithCr = join(gitDataDir, 'repo.git\r');
        const truncatedPrefix = join(gitDataDir, 'repo.git');
        mkdirSync(realDirWithCr, { recursive: true });
        mkdirSync(truncatedPrefix, { recursive: true });

        const checkoutDir = tempDir('hapi-worktreeEnv-trailingcr-checkout-');
        initGitRepo(checkoutDir);

        const fakeGitDir = tempDir('hapi-worktreeEnv-trailingcr-bin-');
        const fakeGitPath = join(fakeGitDir, 'git');
        writeFileSync(fakeGitPath, [
            '#!/bin/sh',
            'if [ "$1" = "rev-parse" ] && [ "$2" = "--git-common-dir" ]; then',
            `    printf '%s\\r\\n' "${truncatedPrefix}"`,
            '    exit 0',
            'fi',
            `exec "${realGitPath}" "$@"`,
            ''
        ].join('\n'));
        chmodSync(fakeGitPath, 0o755);
        setEnv('PATH', `${fakeGitDir}:${process.env.PATH}`);

        const key = discoverGitCommonDir(checkoutDir);

        expect(key).toBe(realpathSync(realDirWithCr));
        expect(key).not.toBe(realpathSync(truncatedPrefix));
    });

    it('does not collide two unrelated repos whose relocated git directories share a parent', () => {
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

        const keyA = discoverGitCommonDir(repoA);
        const keyB = discoverGitCommonDir(repoB);

        expect(keyA).not.toBeNull();
        expect(keyB).not.toBeNull();
        expect(keyA).not.toBe(keyB);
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

        setEnv('GIT_DIR', join(unrelatedRepo, '.git'));
        setEnv('GIT_WORK_TREE', unrelatedRepo);

        const key = discoverGitCommonDir(targetRepo);

        expect(key).toBe(realpathSync(join(targetRepo, '.git')));
        expect(key).not.toBe(realpathSync(join(unrelatedRepo, '.git')));
    });

    it('returns null for a plain, non-git directory', () => {
        const dir = tempDir('hapi-worktreeEnv-nongit-');
        expect(discoverGitCommonDir(dir)).toBeNull();
    });

    it.skipIf(process.platform === 'win32')('resolves through a symlink into a repo subdirectory, re-anchoring git\'s relative output against the real directory', () => {
        // git computes a *relative* --git-common-dir result (e.g. "../.git")
        // against its own getcwd(), which the kernel resolves through
        // symlinks before git ever sees it. Resolving that relative result
        // back against the symlinked path string instead of its realpath is
        // purely textual and cancels out the symlink's own path segment
        // instead of a segment of whatever it points at — landing on a
        // sibling of the symlink rather than the real repo's .git. A
        // symlink straight at a repo's own root never exercises this: the
        // common-dir result there is ".git" with zero ".." hops, so the
        // bug only shows up one level down, which is why this symlinks to a
        // *subdirectory* rather than the repo root itself.
        const realRepo = tempDir('hapi-worktreeEnv-symlink-real-');
        initGitRepo(realRepo);
        const realSub = join(realRepo, 'sub');
        mkdirSync(realSub);
        const elsewhere = tempDir('hapi-worktreeEnv-symlink-elsewhere-');
        const linkedSub = join(elsewhere, 'link-to-sub');
        symlinkSync(realSub, linkedSub);

        const key = discoverGitCommonDir(linkedSub);

        expect(key).toBe(realpathSync(join(realRepo, '.git')));
    });

    it.skipIf(process.platform === 'win32')('returns undefined, not null, when the common-dir probe itself fails inside a real work tree', () => {
        // `null` and `undefined` mean different things a caller must not
        // collapse: `null` is "definitely not a git work tree", safe to
        // fall back to the directory itself; `undefined` is "IS a work
        // tree, but the second probe failed for some other reason", where
        // falling back to the directory itself would reintroduce exactly
        // the present-but-wrong value this mechanism exists to avoid for a
        // linked worktree. This simulates the second probe failing (via a
        // `git` on PATH that fails only `rev-parse --git-common-dir`)
        // while the first still genuinely succeeds against a real repo.
        const repoRoot = tempDir('hapi-worktreeEnv-probefail-repo-');
        initGitRepo(repoRoot);

        const realGitPath = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
        const fakeGitDir = tempDir('hapi-worktreeEnv-probefail-bin-');
        const fakeGitPath = join(fakeGitDir, 'git');
        writeFileSync(fakeGitPath, [
            '#!/bin/sh',
            'if [ "$1" = "rev-parse" ] && [ "$2" = "--git-common-dir" ]; then exit 1; fi',
            `exec "${realGitPath}" "$@"`,
            ''
        ].join('\n'));
        chmodSync(fakeGitPath, 0o755);

        setEnv('PATH', `${fakeGitDir}:${process.env.PATH}`);

        expect(discoverGitCommonDir(repoRoot)).toBeUndefined();
    });

    it.skipIf(process.platform === 'win32')('returns undefined, not null, when the FIRST probe fails inside a real work tree for a reason other than "not a repository"', () => {
        // The exact bug one line earlier than the test above: a directory
        // that genuinely isn't a git repo, and a directory that IS a real
        // work tree but hit some other failure (dubious-ownership
        // protection, a permission error, git transiently missing), both
        // throw from `--is-inside-work-tree` with a nonzero exit and no
        // stdout — indistinguishable by exit code alone. Collapsing both to
        // "not a repo" is safe for the former (realpath(directory) is the
        // *correct* answer for an ordinary non-git directory) but wrong for
        // the latter. This simulates the second kind: the probe fails with
        // stderr that does NOT say "not a git repository", inside a
        // directory that IS a real repo.
        const repoRoot = tempDir('hapi-worktreeEnv-firstprobefail-repo-');
        initGitRepo(repoRoot);

        const realGitPath = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
        const fakeGitDir = tempDir('hapi-worktreeEnv-firstprobefail-bin-');
        const fakeGitPath = join(fakeGitDir, 'git');
        writeFileSync(fakeGitPath, [
            '#!/bin/sh',
            'if [ "$1" = "rev-parse" ] && [ "$2" = "--is-inside-work-tree" ]; then',
            '    echo "fatal: detected dubious ownership in repository" >&2',
            '    exit 128',
            'fi',
            `exec "${realGitPath}" "$@"`,
            ''
        ].join('\n'));
        chmodSync(fakeGitPath, 0o755);

        setEnv('PATH', `${fakeGitDir}:${process.env.PATH}`);

        expect(discoverGitCommonDir(repoRoot)).toBeUndefined();
    });

    it('still returns null, not undefined, for a plain non-git directory even though the probe throws rather than returning cleanly', () => {
        // Confirms the fix above didn't flip the common case: a plain
        // non-git directory makes `--is-inside-work-tree` throw (nonzero
        // exit, no stdout) exactly like the ambiguous case this round
        // fixed — distinguished only by git's own stderr text actually
        // saying "not a git repository", which is the real git binary's
        // real behavior here, not a fixture-only assumption.
        const dir = tempDir('hapi-worktreeEnv-plain-nongit-confirm-');
        expect(discoverGitCommonDir(dir)).toBeNull();
    });

    it.skipIf(process.platform === 'win32')('omits, rather than falls back, for a worktree whose administrative git directory is unavailable', () => {
        // A linked worktree's `.git` pointer names an administrative
        // directory under the primary checkout's `.git/worktrees/<name>`.
        // If that administrative directory is itself gone (deleted,
        // pruned, a race), git's `--is-inside-work-tree` fails with
        // "fatal: not a git repository: <path>" — which contains the
        // *shorter* substring "not a git repository" but is NOT git's
        // ordinary "no repository found at all" diagnostic (that one also
        // says "(or any of the parent directories)"). Matching only the
        // short substring misclassified this as "genuinely not a repo",
        // falling back to the worktree's own plain path — present-but-
        // wrong for a worktree whose sibling sessions (the primary
        // checkout, or other worktrees) still resolve via git-common-dir
        // to the shared key.
        const repoRoot = tempDir('hapi-worktreeEnv-missingworktree-repo-');
        initGitRepo(repoRoot);
        const worktreeContainer = tempDir('hapi-worktreeEnv-missingworktree-wt-');
        const worktreeDir = join(worktreeContainer, 'feat');
        git(repoRoot, ['worktree', 'add', '-q', '-b', 'feat', worktreeDir]);
        const worktreeName = basename(worktreeDir);
        rmSync(join(repoRoot, '.git', 'worktrees', worktreeName), { recursive: true, force: true });

        expect(discoverGitCommonDir(worktreeDir)).toBeUndefined();
    });

    it.skipIf(process.platform === 'win32')('forwards XDG_CONFIG_HOME to the git subprocess, so a trust entry stored there is still honored', () => {
        // git reads its global config from $XDG_CONFIG_HOME/git/config when
        // that variable is set — a user who trusts a shared repository via
        // a `safe.directory` entry stored only at that location would have
        // the trust silently hidden from this probe if the variable were
        // stripped, surfacing as a dubious-ownership failure for a
        // directory the user already explicitly trusted. Rather than
        // reproducing real dubious ownership (needs a UID mismatch, not
        // constructible here), this directly tests the actual mechanism of
        // the fix: whether the env object this code builds for the git
        // subprocess actually carries XDG_CONFIG_HOME through. A fake
        // `git` on PATH checks its own received environment for the
        // variable and fails closed if it's missing — proving pass-through
        // by the same means other tests in this file prove env isolation.
        const realGitPath = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
        const repoRoot = tempDir('hapi-worktreeEnv-xdg-repo-');
        initGitRepo(repoRoot);
        const expectedXdgConfigHome = tempDir('hapi-worktreeEnv-xdg-config-home-');

        const fakeGitDir = tempDir('hapi-worktreeEnv-xdg-bin-');
        const fakeGitPath = join(fakeGitDir, 'git');
        writeFileSync(fakeGitPath, [
            '#!/bin/sh',
            `if [ "$XDG_CONFIG_HOME" != "${expectedXdgConfigHome}" ]; then`,
            '    echo "fatal: simulated dubious ownership (XDG_CONFIG_HOME not forwarded)" >&2',
            '    exit 128',
            'fi',
            `exec "${realGitPath}" "$@"`,
            ''
        ].join('\n'));
        chmodSync(fakeGitPath, 0o755);

        setEnv('PATH', `${fakeGitDir}:${process.env.PATH}`);
        setEnv('XDG_CONFIG_HOME', expectedXdgConfigHome);

        expect(discoverGitCommonDir(repoRoot)).toBe(realpathSync(join(repoRoot, '.git')));
    });

    it.skipIf(process.platform === 'win32' || !existsSync('/dev/shm'))('returns null, not undefined, for a plain non-git directory on a separate mount, not just same-filesystem discovery', () => {
        // git refuses to walk discovery across a filesystem mount boundary
        // unless GIT_DISCOVERY_ACROSS_FILESYSTEM is set, and reports a
        // *different* message when that happens — "not a git repository
        // (or any parent up to mount point ...) Stopping at filesystem
        // boundary" — than the ordinary walk-to-root case ("... (or any of
        // the parent directories)"). Both mean "genuinely no repo here",
        // but only the first phrasing was recognized before this fix, so a
        // plain non-git directory on a separate mount (tmpfs at /dev/shm,
        // a container volume, a separate disk) fell into the ambiguous
        // "unknown" bucket (omitting the key) instead of correctly
        // classifying as "not a repo" (where resolveProjectCanonicalKey
        // falls back to realpath(directory), the correct basis here).
        const dir = mkdtempSync('/dev/shm/hapi-worktreeEnv-fsboundary-');
        temps.push(dir);

        expect(discoverGitCommonDir(dir)).toBeNull();
    });
});
