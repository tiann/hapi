import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { logger } from '@/ui/logger';
import { discoverGitCommonDir, minimalGitEnv, readWorktreeEnv } from './worktreeEnv';

// Only `statSync` needs to be mockable (for the mount-boundary test below,
// which fakes device IDs rather than depending on a real separate mount).
// Defaults to the real implementation for every other call in this file.
vi.mock('node:fs', async (importOriginal) => {
    const actual = await importOriginal<typeof import('node:fs')>();
    return { ...actual, statSync: vi.fn(actual.statSync) };
});
import { statSync as mockableStatSync } from 'node:fs';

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
        // Reverse (LIFO), not push order: `setEnv` captures each call's
        // "original" value at the moment it's called, so when a test's own
        // `setEnv` call for a key stacks on top of the `beforeEach` default
        // for that same key, draining in push order runs the *outer*
        // closure last — restoring to the `beforeEach`'s value instead of
        // the true pre-suite ambient one, leaking it into the rest of the
        // worker process. Confirmed by direct repro: with LIFO draining,
        // ambient GIT_CONFIG_GLOBAL=undefined survives a beforeEach
        // default plus a test's own override; with push-order draining it
        // didn't — came back as '/dev/null'.
        for (const restore of restoreEnv.splice(0).reverse()) restore();
    });

    // Hermetic by default for the whole test body — both the `git()`
    // fixture-setup helper below AND every `discoverGitCommonDir()` call a
    // test makes directly, since the latter builds its own `minimalGitEnv()`
    // internally and has no per-call way to override it. An earlier version
    // of this fix only forced GIT_CONFIG_GLOBAL/SYSTEM to /dev/null inside
    // the `git()` helper, which covered fixture setup but left the actual
    // assertion exposed to whatever real git config exists on the machine
    // running the suite — confirmed as a real gap, not hypothetical, by a
    // bot review catching it on a new bare-repo test that had no fixture
    // step of its own to hide behind. Controlling it once here, rather than
    // per git() invocation, means the next git call anyone adds to this
    // file inherits the same hermeticity instead of needing its own copy.
    // The handful of tests below that specifically exercise forwarding
    // (`forwards GIT_CONFIG_GLOBAL/SYSTEM/...`) call `setEnv` themselves
    // afterward to override this default with their own controlled value.
    //
    // Also fences discovery at tmpdir() itself: every fixture in this file
    // lives one level below it (via tempDir() below), so if TMPDIR points
    // inside a real git checkout (a developer's own machine setup, not
    // anything this file controls), a "returns null"/"omits" test's
    // fixture would otherwise be nested inside that ancestor repository
    // and resolve its real key instead — the identical TMPDIR-dependent
    // fragility already fixed once in cli/src/agent/sessionFactory.test.ts,
    // found here by sweeping this file for the same shape rather than
    // waiting for it to be reported test by test.
    beforeEach(() => {
        setEnv('GIT_CONFIG_GLOBAL', '/dev/null');
        setEnv('GIT_CONFIG_SYSTEM', '/dev/null');
        setEnv('GIT_CEILING_DIRECTORIES', tmpdir());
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
    // GIT_CONFIG_GLOBAL/SYSTEM come from the beforeEach above, already
    // forced to /dev/null by the time any test body runs.
    function git(cwd: string, args: string[]): void {
        execFileSync('git', args, {
            cwd,
            stdio: ['ignore', 'ignore', 'pipe'],
            env: {
                ...minimalGitEnv(),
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

    it.skipIf(process.platform === 'win32')('omits the key, rather than trusting a lossily-decoded path, when git-common-dir output contains a byte that is not valid UTF-8', () => {
        // POSIX filenames can legally contain any byte except NUL and `/`,
        // including bytes that are not valid UTF-8 on their own (0xFF is
        // never valid in any position of a UTF-8 sequence). `Buffer#toString`
        // (which `execFileSync`'s own `encoding: 'utf8'` option used
        // internally) silently replaces such bytes with U+FFFD rather than
        // failing — confirmed by direct repro before writing this test.
        // A relocated git-common-dir path containing such a byte would,
        // decoded that way, describe a *different* string than the real
        // directory — risking a present, wrong key if some unrelated
        // directory happens to exist at the replacement-character spelling,
        // not the safe omission this mechanism otherwise prefers. A fake
        // `git` on PATH exercises the real claim (this code's own output
        // handling for a byte sequence git's stdout could legitimately
        // contain), the same technique as the trailing-CR test above.
        const realGitPath = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
        const checkoutDir = tempDir('hapi-worktreeEnv-invalidutf8-checkout-');
        initGitRepo(checkoutDir);

        const fakeGitDir = tempDir('hapi-worktreeEnv-invalidutf8-bin-');
        const fakeGitPath = join(fakeGitDir, 'git');
        writeFileSync(fakeGitPath, [
            '#!/bin/sh',
            'if [ "$1" = "rev-parse" ] && [ "$2" = "--git-common-dir" ]; then',
            '    printf "/tmp/hapi-worktreeEnv-invalidutf8-\\377-repo.git\\n"',
            '    exit 0',
            'fi',
            `exec "${realGitPath}" "$@"`,
            ''
        ].join('\n'));
        chmodSync(fakeGitPath, 0o755);
        setEnv('PATH', `${fakeGitDir}:${process.env.PATH}`);

        expect(discoverGitCommonDir(checkoutDir)).toBeUndefined();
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
        // Unlike every other test in this file, this one's correctness
        // depends on a fact the beforeEach's GIT_CEILING_DIRECTORIES fence
        // can't supply: that no real .git exists anywhere above this
        // fixture. The fence stops the *git subprocess* from crossing a
        // boundary, but this function's own filesystem pre-scan
        // (hasGitEntryAtOrAbove) walks the real directory tree directly
        // with lstatSync, independent of any git env var — if TMPDIR
        // genuinely points inside a git checkout, the pre-scan would still
        // find that real ancestor .git and this test would assert the
        // wrong thing (undefined, not null) for a directory that, in that
        // specific environment, really is inside a repository. Mocks the
        // fixture's own device ID to differ from its parent's — the same
        // "separate filesystem" boundary the mount-boundary test below
        // simulates — so the walk stops right after checking `dir` itself,
        // never reaching whatever may or may not exist above it on disk.
        const dir = tempDir('hapi-worktreeEnv-nongit-');

        const realStatSync = vi.mocked(mockableStatSync).getMockImplementation();
        if (!realStatSync) throw new Error('expected a default mock implementation for statSync');
        const resolvedDir = realpathSync(dir);
        vi.mocked(mockableStatSync).mockImplementation((path, ...rest) => {
            const real = realStatSync(path, ...rest);
            if (String(path) !== resolvedDir) return real;
            return Object.assign(Object.create(Object.getPrototypeOf(real)), real, { dev: -1 });
        });

        try {
            expect(discoverGitCommonDir(dir)).toBeNull();
        } finally {
            vi.mocked(mockableStatSync).mockImplementation(realStatSync);
        }
    });

    it('omits the key for a standalone bare repository — recognized directly via looksLikeBareRepository, not by walking past it', () => {
        // A bare repo (`git init --bare`) has no working tree and no `.git`
        // entry at all: HEAD, objects, and refs sit directly inside it.
        // `hasGitEntryAtOrAbove` recognizes `objects`+`refs` at `resolvedDir`
        // itself (see `looksLikeBareRepository`'s own doc comment for why
        // `HEAD` isn't required) and reports 'found' right there — no
        // climbing past `bareDir` needed, so unlike an earlier version of
        // this test, no device-ID mock is needed either to keep the result
        // independent of whatever TMPDIR's own ancestry happens to be: this
        // check fires before any climbing, regardless of what (if anything)
        // sits above `bareDir`.
        //
        // `resolvedIsBareRepository` is what actually produces the
        // omission here, for consistency with the nested case below: both
        // are the SAME bare repository shape, and both now take the same
        // path to the same `undefined` outcome, rather than this one
        // reaching `null` via "not found" and the other reaching
        // `undefined` via "found but discarded" — the inconsistency an
        // earlier version of this mechanism had.
        const bareDir = tempDir('hapi-worktreeEnv-bare-');
        git(bareDir, ['init', '--bare', '-q', '-b', 'main']);

        expect(discoverGitCommonDir(bareDir)).toBeUndefined();
    });

    it('omits the key for a bare repository nested inside a real checkout, the same as the identical standalone bare repository above', () => {
        // The inconsistency `resolvedIsBareRepository` guards against: this
        // is the SAME bare-repository shape as the standalone test above,
        // just with a real enclosing checkout present too. `looksLikeBareRepository`
        // recognizes `bareDir` itself via its own `objects`/`refs`,
        // regardless of what sits above it, so `hasGitEntryAtOrAbove` never
        // even needs to climb to the enclosing `.git` here — the two tests
        // reach the identical `{state: 'found', at: bareDir}` the identical
        // way. Before `resolvedIsBareRepository` existed, the probe would
        // have resolved and trusted `bareDir`'s own real, present identity
        // (git recognizes it as a bare repository before any fence ever
        // matters) — this test exists to confirm that's no longer what
        // happens, now that both reach the same omission for the same
        // reason rather than one reaching it by "not found" and the other
        // by discarding a real answer.
        //
        // `undefined`, not `null`: a `.git`-shaped candidate WAS found
        // (via `looksLikeBareRepository`, not a literal `.git` entry) and
        // git DID resolve successfully. This is a deliberate discard of a
        // real answer for consistency, not "no identity found" — the
        // `undefined`/anomaly category this file's own doc comment
        // describes, even though the caller omits the key identically
        // either way.
        const outerRepo = tempDir('hapi-worktreeEnv-nestedbare-outer-');
        initGitRepo(outerRepo);
        const bareDir = join(outerRepo, 'nested-bare');
        mkdirSync(bareDir);
        git(bareDir, ['init', '--bare', '-q', '-b', 'main']);

        expect(discoverGitCommonDir(bareDir)).toBeUndefined();
    });

    it('omits, rather than inheriting the enclosing repository\'s key, when a broken bare repository — missing HEAD — is nested inside a real checkout', () => {
        // The escape this guards against, confirmed by direct repro against
        // real git before writing this test: with `HEAD` deleted, a bare
        // repository no longer looks valid to git's own recognition
        // (`git rev-parse --is-bare-repository`, run from inside it,
        // answers `false` — correctly, for the ENCLOSING checkout it
        // nonfatally falls through to, not a lie about the bare repo
        // itself). `resolvedIsBareRepository` can't catch this: it's
        // asking a true question about the wrong subject, the same shape
        // as the escape the dangling-`.git`-symlink and missing-HEAD
        // `.git`-directory cases already needed a FENCE for, not a
        // post-hoc classification. `looksLikeBareRepository` closes it the
        // same way those do: recognized at `bareDir` itself via
        // `objects`/`refs` alone (deliberately not `HEAD` — see that
        // function's own doc comment for why requiring it would make this
        // exact test's case invisible to the check), so the ceiling lands
        // at `bareDir`'s own parent and git's fenced probe fails cleanly
        // rather than climbing past it to the enclosing repository.
        //
        // Without `looksLikeBareRepository`, this returns the enclosing
        // checkout's real `.git` common dir — a present, wrong key for a
        // directory that in a healthy state would have (and, repaired,
        // will again have) its own identity.
        const outerRepo = tempDir('hapi-worktreeEnv-brokenbare-outer-');
        initGitRepo(outerRepo);
        const bareDir = join(outerRepo, 'broken-bare');
        mkdirSync(bareDir);
        git(bareDir, ['init', '--bare', '-q', '-b', 'main']);
        rmSync(join(bareDir, 'HEAD'));

        expect(discoverGitCommonDir(bareDir)).toBeUndefined();
    });

    it('omits, rather than inheriting the enclosing repository\'s key, when the session directory is a subdirectory of a broken bare repository, not its root', () => {
        // The sibling case the test above can't exercise: `looksLikeBareRepository`
        // is checked at every directory the climb loop was already going
        // to visit, not only the first — this is what exercises that,
        // rather than only the single-level case. A session directory
        // inside a bare repository's OWN subdirectory (`objects`, `refs`,
        // `hooks` — an odd but reachable session root) has no
        // `objects`/`refs` of its OWN, so `looksLikeBareRepository` does
        // not fire for it directly; without this check running again on
        // every directory the climb visits (not just the first), the walk
        // would pass straight through the broken bare repo's own root —
        // which a one-shot, resolvedDir-only check would have missed
        // entirely — and keep climbing to find the ENCLOSING checkout's
        // `.git`, landing on the identical present-wrong-key escape one
        // level further out. Confirmed by direct repro before writing this
        // test.
        const outerRepo = tempDir('hapi-worktreeEnv-brokenbare-subdir-outer-');
        initGitRepo(outerRepo);
        const bareDir = join(outerRepo, 'broken-bare');
        mkdirSync(bareDir);
        git(bareDir, ['init', '--bare', '-q', '-b', 'main']);
        rmSync(join(bareDir, 'HEAD'));

        expect(discoverGitCommonDir(join(bareDir, 'objects'))).toBeUndefined();
    });

    it('still resolves an ordinary checkout whose root happens to carry a full set of bare-repository-shaped markers of its own, rather than misclassifying it as bare', () => {
        // The false-positive risk `looksLikeBareRepository` trades for,
        // flipped the other direction from every other test in this
        // file: `objects`, `refs`, AND `config` all present at a project
        // root that also has its own genuine `.git`. Resolves correctly
        // regardless of which check `hasGitEntryAtOrAbove`'s loop runs
        // first at this level — confirmed by direct repro, reversing that
        // order and rerunning this exact test, that it still passes:
        // `resolvedIsBareRepository`'s own post-hoc `git` query (run
        // downstream, from `resolvedDir` itself) rescues a same-level
        // false positive either way, since git's classification of
        // `resolvedDir` only cares whether IT genuinely has a working
        // `.git`, not which marker set made the walk stop there. Kept as
        // a regression test anyway for the outcome itself, not as proof
        // of the ordering (see hasGitEntryAtOrAbove's own doc comment for
        // why that ordering is kept regardless).
        const repoRoot = tempDir('hapi-worktreeEnv-fakebaremarkers-');
        initGitRepo(repoRoot);
        mkdirSync(join(repoRoot, 'objects'));
        mkdirSync(join(repoRoot, 'refs'));
        writeFileSync(join(repoRoot, 'config'), 'not actually a git config\n');

        expect(discoverGitCommonDir(repoRoot)).toBe(realpathSync(join(repoRoot, '.git')));
    });

    it('documents, rather than silently permits, the residual: an INTERMEDIATE ancestor coincidentally carrying all three bare-repository markers still omits a resolvable enclosing key', () => {
        // Not a regression test for a fix — a documented boundary, same
        // shape as the HEAD+config residual test above. The test two
        // above this one (checkout ROOT with all three markers) is
        // rescued by `resolvedIsBareRepository`'s downstream git query,
        // because that directory also has its own genuine `.git`. This
        // one has none: a directory with `objects`/`refs`/`config` but
        // no `.git` of its own, nested inside a real checkout. There is
        // no git query downstream that can rescue this one — the ceiling
        // is already wrong before any subprocess runs, exactly like the
        // two-marker version this was raised against before `config` was
        // added, just requiring a three-way coincidence instead of a
        // two-way one now. Accepted per `looksLikeBareRepository`'s own
        // doc comment ("two directory names AND a file... is not [a
        // plausible accidental collision]"): existence-only checks can
        // reduce this collision's probability, never eliminate it,
        // without reading file content and re-validating it against
        // git's own parsing (exactly the "second git-based semantic
        // validation step" this file's history already rejected as
        // disproportionate). Confirmed by direct repro before writing
        // this test.
        const outerRepo = tempDir('hapi-worktreeEnv-fakebare-threemarker-outer-');
        initGitRepo(outerRepo);
        const fakeBareAncestor = join(outerRepo, 'fakebare');
        mkdirSync(fakeBareAncestor);
        mkdirSync(join(fakeBareAncestor, 'objects'));
        mkdirSync(join(fakeBareAncestor, 'refs'));
        writeFileSync(join(fakeBareAncestor, 'config'), 'not actually a git config\n');
        const sessionDir = join(fakeBareAncestor, 'deep', 'session');
        mkdirSync(sessionDir, { recursive: true });

        // The message, not just the surrounding comment, carries the
        // intent: a red run here is read in CI output long before anyone
        // opens this file.
        expect(
            discoverGitCommonDir(sessionDir),
            'This boundary was accepted deliberately (see looksLikeBareRepository\'s own doc comment) -- existence-only markers cannot distinguish a three-way accidental collision from a real bare repository without reading file content. If you have actually closed it (e.g. by validating config content against git\'s own parsing), update this test\'s expectation rather than reverting whatever change made it fail.'
        ).toBeUndefined();
    });

    it('still resolves a healthy nested checkout whose INTERMEDIATE ancestor merely happens to contain top-level objects/ and refs/ directories, rather than wrongly omitting a present key', () => {
        // The real false-positive cost of checking `looksLikeBareRepository`
        // at every level the climb visits (see hasGitEntryAtOrAbove's doc
        // comment), not just `resolvedDir` itself: a false positive at an
        // INTERMEDIATE ancestor isn't equivalent to "no `.git` entry found"
        // the way a false positive at `resolvedDir` alone would be --
        // confirmed by direct repro before this `config` requirement was
        // added, where an ancestor with only `objects`/`refs` (no
        // `config`) got the walk fenced right there, and the correctly-
        // resolving enclosing repository one level up was wrongly omitted
        // instead. Requiring `config` too (see `looksLikeBareRepository`'s
        // own doc comment) closes it: this ancestor has none, so the walk
        // correctly climbs past it and resolves the real, enclosing
        // repository's identity.
        const outerRepo = tempDir('hapi-worktreeEnv-fakebare-ancestor-outer-');
        initGitRepo(outerRepo);
        const fakeBareAncestor = join(outerRepo, 'fakebare');
        mkdirSync(fakeBareAncestor);
        mkdirSync(join(fakeBareAncestor, 'objects'));
        mkdirSync(join(fakeBareAncestor, 'refs'));
        const sessionDir = join(fakeBareAncestor, 'deep', 'session');
        mkdirSync(sessionDir, { recursive: true });

        expect(discoverGitCommonDir(sessionDir)).toBe(realpathSync(join(outerRepo, '.git')));
    });

    it('documents, rather than silently permits, the residual: a bare repository missing BOTH HEAD and config still leaks the enclosing checkout\'s key', () => {
        // Not a regression test for a fix — a documented boundary, so a
        // future change to this file either preserves it knowingly or
        // forces this test to be revisited, rather than silently
        // widening or narrowing it. `looksLikeBareRepository`'s own doc
        // comment names this as the accepted residual: `config` survives
        // `HEAD` alone being missing or corrupted (see the broken-bare-
        // repository tests above), but git's own `core.bare` recognition
        // lives in `config` too, so a candidate missing BOTH isn't
        // recognized by git itself either — confirmed by direct repro —
        // and this check, which exists only to recognize what git itself
        // would, has nothing left to recognize here. The result is the
        // SAME present-wrong-key escape the rest of this mechanism exists
        // to close, just reached through a narrower door: deliberate
        // deletion or corruption of `config` specifically, not an
        // ordinary interruption (a genuine kill-9-interrupted clone
        // leaves `config` intact — see the other broken-bare-repository
        // tests).
        const outerRepo = tempDir('hapi-worktreeEnv-residual-outer-');
        initGitRepo(outerRepo);
        const bareDir = join(outerRepo, 'doubly-broken-bare');
        mkdirSync(bareDir);
        git(bareDir, ['init', '-q', '--bare', '-b', 'main']);
        rmSync(join(bareDir, 'HEAD'));
        rmSync(join(bareDir, 'config'));

        // The message, not just the surrounding comment, carries the
        // intent: a red run here is read in CI output long before anyone
        // opens this file, and the usual instinct for a red test is to
        // "fix" it back toward the leak this documents.
        expect(
            discoverGitCommonDir(bareDir),
            'This boundary was accepted deliberately (see looksLikeBareRepository\'s own doc comment) -- if you have actually closed it, update this test\'s expectation rather than reverting whatever change made it fail.'
        ).toBe(realpathSync(join(outerRepo, '.git')));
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

        setEnv('HAPI_WORKTREE_BASE_PATH', '');
        setEnv('HAPI_INVOKED_CWD', linkedSub);
        expect(readWorktreeEnv()).toBeNull();
    });

    it.skipIf(process.platform === 'win32')('returns undefined — a .git entry was found but git itself failed — logging the raw message without branching on it', () => {
        // Earlier rounds classified *why* a probe failed by matching git's
        // stderr text, trying to distinguish "genuinely not a repo"
        // (fall back) from "ambiguous" (omit). Deleted for being an
        // unbounded, version/locale-dependent enumeration, then an
        // intermediate version collapsed the whole distinction to a
        // uniform fallback — which missed that a transient failure here
        // can disagree with a sibling session of the identical directory
        // that succeeds. The split is restored, but answered by a plain
        // filesystem check (hasGitEntryAtOrAbove) instead of stderr text:
        // this directory genuinely has a `.git` entry (a real repo), so a
        // failure here is ambiguous and must omit, not fall back — logged
        // so a systematic failure stays discoverable without classifying
        // its content. This simulates a dubious-ownership-style failure
        // on the probe itself.
        const repoRoot = tempDir('hapi-worktreeEnv-probefail-repo-');
        initGitRepo(repoRoot);

        const realGitPath = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
        const fakeGitDir = tempDir('hapi-worktreeEnv-probefail-bin-');
        const fakeGitPath = join(fakeGitDir, 'git');
        writeFileSync(fakeGitPath, [
            '#!/bin/sh',
            'if [ "$1" = "rev-parse" ] && [ "$2" = "--git-common-dir" ]; then',
            '    echo "fatal: detected dubious ownership in repository" >&2',
            '    exit 128',
            'fi',
            `exec "${realGitPath}" "$@"`,
            ''
        ].join('\n'));
        chmodSync(fakeGitPath, 0o755);

        setEnv('PATH', `${fakeGitDir}:${process.env.PATH}`);

        const debugSpy = vi.spyOn(logger, 'debug');
        try {
            expect(discoverGitCommonDir(repoRoot)).toBeUndefined();
            const logged = debugSpy.mock.calls.map((call) => String(call[0])).join('\n');
            // The log message carries the resolved (realpath'd) directory
            // the probe actually ran in, not the raw tempDir() string — on
            // a symlinked temp root (e.g. macOS's /var/folders) those
            // differ, and asserting the unresolved string would fail there
            // despite the code being correct.
            expect(logged).toContain(realpathSync(repoRoot));
            expect(logged).toContain('dubious ownership');
        } finally {
            debugSpy.mockRestore();
        }
    });

    it.skipIf(process.platform === 'win32')('returns undefined for a worktree whose administrative git directory is unavailable', () => {
        // A linked worktree's `.git` pointer (a *file*, not a directory —
        // confirmed present at the worktree's own root even after this)
        // names an administrative directory under the primary checkout's
        // `.git/worktrees/<name>`. If that administrative directory is
        // itself gone (deleted, pruned, a race), hasGitEntryAtOrAbove
        // still finds the pointer file and defers to git, which then
        // fails — landing correctly in the "found, but git failed" branch
        // (undefined, omit), not the "no .git entry" branch (null,
        // fallback). Kept as a real-construction regression check.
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

    it.skipIf(process.platform === 'win32')('passes an empty XDG_CONFIG_HOME through unchanged, rather than anchoring it to a real directory', () => {
        // Anchoring a relative value against this process's own
        // invocation directory is correct for a genuinely relative
        // path, but git gives an EMPTY XDG_CONFIG_HOME a specific
        // meaning of its own — "use the default, $HOME/.config" —
        // which anchoring to a real, non-empty directory would destroy:
        // git would then look in that directory instead of applying
        // its own default, the same "present but wrong" shape this
        // whole mechanism exists to avoid elsewhere. Confirmed by
        // direct repro before fixing: an empty XDG_CONFIG_HOME, left
        // untouched, correctly fell through to $HOME/.config and found
        // a planted config there; anchored to a real directory instead,
        // that same lookup failed. The fake git here checks for the
        // EMPTY string specifically, which it would never see if an
        // empty value got resolved against a non-empty invocation
        // directory first.
        const realGitPath = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
        const repoRoot = tempDir('hapi-worktreeEnv-xdg-empty-repo-');
        initGitRepo(repoRoot);

        const fakeGitDir = tempDir('hapi-worktreeEnv-xdg-empty-bin-');
        const fakeGitPath = join(fakeGitDir, 'git');
        writeFileSync(fakeGitPath, [
            '#!/bin/sh',
            'if [ -n "$XDG_CONFIG_HOME" ]; then',
            '    echo "fatal: empty XDG_CONFIG_HOME was anchored to a non-empty value ($XDG_CONFIG_HOME)" >&2',
            '    exit 128',
            'fi',
            `exec "${realGitPath}" "$@"`,
            ''
        ].join('\n'));
        chmodSync(fakeGitPath, 0o755);

        setEnv('PATH', `${fakeGitDir}:${process.env.PATH}`);
        setEnv('XDG_CONFIG_HOME', '');

        expect(discoverGitCommonDir(repoRoot)).toBe(realpathSync(join(repoRoot, '.git')));
    });

    it.skipIf(process.platform === 'win32')('forwards GIT_CONFIG_GLOBAL to the git subprocess, so a trust entry stored there is still honored', () => {
        // Same mechanism as the XDG_CONFIG_HOME test above, for the other
        // way to relocate git's global config: GIT_CONFIG_GLOBAL names a
        // path to use instead of ~/.gitconfig. Verified by direct repro
        // (`git config --get safe.directory` finds an entry stored only at
        // a custom GIT_CONFIG_GLOBAL path when the variable is set, finds
        // nothing when it's stripped) before adding it to the allowlist.
        const realGitPath = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
        const repoRoot = tempDir('hapi-worktreeEnv-gitconfigglobal-repo-');
        initGitRepo(repoRoot);
        const expectedGitConfigGlobal = join(tempDir('hapi-worktreeEnv-gitconfigglobal-home-'), 'custom-gitconfig');

        const fakeGitDir = tempDir('hapi-worktreeEnv-gitconfigglobal-bin-');
        const fakeGitPath = join(fakeGitDir, 'git');
        writeFileSync(fakeGitPath, [
            '#!/bin/sh',
            `if [ "$GIT_CONFIG_GLOBAL" != "${expectedGitConfigGlobal}" ]; then`,
            '    echo "fatal: simulated dubious ownership (GIT_CONFIG_GLOBAL not forwarded)" >&2',
            '    exit 128',
            'fi',
            `exec "${realGitPath}" "$@"`,
            ''
        ].join('\n'));
        chmodSync(fakeGitPath, 0o755);

        setEnv('PATH', `${fakeGitDir}:${process.env.PATH}`);
        setEnv('GIT_CONFIG_GLOBAL', expectedGitConfigGlobal);

        expect(discoverGitCommonDir(repoRoot)).toBe(realpathSync(join(repoRoot, '.git')));
    });

    it.skipIf(process.platform === 'win32')('anchors a relative GIT_CONFIG_GLOBAL against this process\'s own invocation directory, not the probe\'s target directory', () => {
        // A relative GIT_CONFIG_GLOBAL, forwarded verbatim, resolves
        // against whatever directory the git subprocess is actually
        // invoked in — the probe's target `dir`, which for a
        // Codex-attached thread is externally influenced. Confirmed by
        // direct repro before fixing: a relative GIT_CONFIG_GLOBAL read
        // a planted config file from the target directory instead of
        // the operator's real one. Fixed by anchoring any relative value
        // against this process's own invocation directory
        // (getInvokedCwd()) before forwarding it, the same fix shape
        // as #2983's own PATH stripping — resolve against the directory
        // the operator actually invoked this process from, not
        // wherever the probe happens to be scoped to.
        const realGitPath = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
        const repoRoot = tempDir('hapi-worktreeEnv-gitconfigglobal-relative-repo-');
        initGitRepo(repoRoot);

        // Controlled explicitly, not left to default to this test
        // process's own `process.cwd()` (the cli/ package root): an
        // ambient HAPI_INVOKED_CWD, if the environment running this
        // suite happens to have one set, would otherwise silently shift
        // what getInvokedCwd() returns out from under the computed
        // expectation below.
        const invokedCwd = tempDir('hapi-worktreeEnv-gitconfigglobal-invokedcwd-');
        setEnv('HAPI_INVOKED_CWD', invokedCwd);

        const relativeGitConfigGlobal = 'relative-custom-gitconfig';
        const expectedAnchoredPath = resolve(invokedCwd, relativeGitConfigGlobal);

        const fakeGitDir = tempDir('hapi-worktreeEnv-gitconfigglobal-relative-bin-');
        const fakeGitPath = join(fakeGitDir, 'git');
        writeFileSync(fakeGitPath, [
            '#!/bin/sh',
            `if [ "$GIT_CONFIG_GLOBAL" != "${expectedAnchoredPath}" ]; then`,
            `    echo "fatal: GIT_CONFIG_GLOBAL was not anchored (got: $GIT_CONFIG_GLOBAL, expected: ${expectedAnchoredPath})" >&2`,
            '    exit 128',
            'fi',
            `exec "${realGitPath}" "$@"`,
            ''
        ].join('\n'));
        chmodSync(fakeGitPath, 0o755);

        setEnv('PATH', `${fakeGitDir}:${process.env.PATH}`);
        setEnv('GIT_CONFIG_GLOBAL', relativeGitConfigGlobal);

        expect(discoverGitCommonDir(repoRoot)).toBe(realpathSync(join(repoRoot, '.git')));
    });

    it.skipIf(process.platform === 'win32')('forwards GIT_CONFIG_SYSTEM to the git subprocess, so a trust entry stored there is still honored', () => {
        // Same mechanism as the two tests above, for the system-wide case:
        // GIT_CONFIG_SYSTEM names a path to use instead of /etc/gitconfig —
        // the location a shared machine's administrator, not its user,
        // would store a safe.directory entry at. Verified by direct repro
        // (`git config --get safe.directory` finds an entry stored only at
        // a custom GIT_CONFIG_SYSTEM path when the variable is set, finds
        // nothing when it's stripped) before adding it to the allowlist.
        const realGitPath = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
        const repoRoot = tempDir('hapi-worktreeEnv-gitconfigsystem-repo-');
        initGitRepo(repoRoot);
        const expectedGitConfigSystem = join(tempDir('hapi-worktreeEnv-gitconfigsystem-etc-'), 'custom-gitconfig');

        const fakeGitDir = tempDir('hapi-worktreeEnv-gitconfigsystem-bin-');
        const fakeGitPath = join(fakeGitDir, 'git');
        writeFileSync(fakeGitPath, [
            '#!/bin/sh',
            `if [ "$GIT_CONFIG_SYSTEM" != "${expectedGitConfigSystem}" ]; then`,
            '    echo "fatal: simulated dubious ownership (GIT_CONFIG_SYSTEM not forwarded)" >&2',
            '    exit 128',
            'fi',
            `exec "${realGitPath}" "$@"`,
            ''
        ].join('\n'));
        chmodSync(fakeGitPath, 0o755);

        setEnv('PATH', `${fakeGitDir}:${process.env.PATH}`);
        setEnv('GIT_CONFIG_SYSTEM', expectedGitConfigSystem);

        expect(discoverGitCommonDir(repoRoot)).toBe(realpathSync(join(repoRoot, '.git')));
    });

    it.skipIf(process.platform === 'win32')('forwards GIT_CONFIG_NOSYSTEM to the git subprocess, so an operator\'s opt-out of system config is honored, not silently reversed', () => {
        // The opposite direction from the GIT_CONFIG_SYSTEM test above:
        // GIT_CONFIG_NOSYSTEM is an operator- or CI-runner-set opt-out that
        // suppresses system config entirely (hardening against an
        // untrusted system-level config), not a relocation. Dropping it
        // would make this probe silently re-enable exactly what the
        // operator's own git was told to skip. Verified by direct repro:
        // `git config --get safe.directory` finds a GIT_CONFIG_SYSTEM
        // entry when GIT_CONFIG_NOSYSTEM is unset, finds nothing once
        // GIT_CONFIG_NOSYSTEM is set, regardless of GIT_CONFIG_SYSTEM.
        const realGitPath = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
        const repoRoot = tempDir('hapi-worktreeEnv-nosystem-repo-');
        initGitRepo(repoRoot);

        const fakeGitDir = tempDir('hapi-worktreeEnv-nosystem-bin-');
        const fakeGitPath = join(fakeGitDir, 'git');
        writeFileSync(fakeGitPath, [
            '#!/bin/sh',
            'if [ "$GIT_CONFIG_NOSYSTEM" != "1" ]; then',
            '    echo "fatal: simulated dubious ownership (GIT_CONFIG_NOSYSTEM not forwarded)" >&2',
            '    exit 128',
            'fi',
            `exec "${realGitPath}" "$@"`,
            ''
        ].join('\n'));
        chmodSync(fakeGitPath, 0o755);

        setEnv('PATH', `${fakeGitDir}:${process.env.PATH}`);
        setEnv('GIT_CONFIG_NOSYSTEM', '1');

        expect(discoverGitCommonDir(repoRoot)).toBe(realpathSync(join(repoRoot, '.git')));
    });

    it.skipIf(process.platform === 'win32')('forwards GIT_CEILING_DIRECTORIES to the git subprocess, so an operator\'s discovery fence is honored, not walked past', () => {
        // Unlike the config-location variables above, GIT_CEILING_DIRECTORIES
        // doesn't change which config git reads — it fences git's own
        // upward walk at a directory boundary the operator explicitly set.
        // Dropping it would let this probe walk straight past a boundary
        // the operator's own git refuses to cross, surfacing an ancestor
        // repository's identity as the key for a directory where the
        // operator's git would say "not a git repository". Verified by
        // direct repro: the same `git rev-parse --git-common-dir` that
        // walks up and finds a repo with no ceiling set fails outright once
        // GIT_CEILING_DIRECTORIES names an intermediate directory.
        const realGitPath = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
        const repoRoot = tempDir('hapi-worktreeEnv-ceiling-repo-');
        initGitRepo(repoRoot);
        const expectedCeiling = tempDir('hapi-worktreeEnv-ceiling-fence-');

        const fakeGitDir = tempDir('hapi-worktreeEnv-ceiling-bin-');
        const fakeGitPath = join(fakeGitDir, 'git');
        writeFileSync(fakeGitPath, [
            '#!/bin/sh',
            // Contains, not equals: discoverGitCommonDir now appends its
            // own discovery-candidate-derived ceiling (see
            // withDiscoveryCeiling) to whatever the operator already set,
            // rather than replacing it — so the operator's own value
            // survives as one entry in a colon-separated list, not the
            // whole value.
            `case ":$GIT_CEILING_DIRECTORIES:" in *":${expectedCeiling}:"*) ;; *)`,
            '    echo "fatal: simulated dubious ownership (GIT_CEILING_DIRECTORIES not forwarded)" >&2',
            '    exit 128',
            ';; esac',
            `exec "${realGitPath}" "$@"`,
            ''
        ].join('\n'));
        chmodSync(fakeGitPath, 0o755);

        setEnv('PATH', `${fakeGitDir}:${process.env.PATH}`);
        setEnv('GIT_CEILING_DIRECTORIES', expectedCeiling);

        expect(discoverGitCommonDir(repoRoot)).toBe(realpathSync(join(repoRoot, '.git')));
    });

    it.skipIf(process.platform === 'win32')('bounds the git probe with a timeout, so an unresponsive checkout can\'t hang the probe forever', () => {
        // This probe runs synchronously during Codex attach, against a
        // thread's own checkout directory, before the hub session even
        // exists — a directory this process doesn't control the
        // filesystem health of. Without a bound, a `.git` directory (or
        // its commondir-redirected target) on an unresponsive mount
        // could hang `execFileSync` indefinitely, stalling the entire
        // synchronous attach flow, not just this one probe. A fake
        // `git` that never exits stands in for that unresponsive
        // filesystem — the real failure mode isn't a git bug, it's the
        // underlying I/O never completing, which looks identical to the
        // probe either way (git hangs because the kernel call it's
        // blocked in hangs). Asserts the probe actually gives up well
        // before the fake script's own (much longer) sleep would have
        // returned, proving the bound is real rather than coincidental.
        const repoRoot = tempDir('hapi-worktreeEnv-timeout-repo-');
        initGitRepo(repoRoot);

        const fakeGitDir = tempDir('hapi-worktreeEnv-timeout-bin-');
        const fakeGitPath = join(fakeGitDir, 'git');
        writeFileSync(fakeGitPath, [
            '#!/bin/sh',
            'sleep 30',
            ''
        ].join('\n'));
        chmodSync(fakeGitPath, 0o755);

        setEnv('PATH', `${fakeGitDir}:${process.env.PATH}`);

        const start = Date.now();
        expect(discoverGitCommonDir(repoRoot)).toBeUndefined();
        const elapsedMs = Date.now() - start;
        expect(elapsedMs).toBeLessThan(15_000);
    }, 20_000);

    it.skipIf(process.platform === 'win32')('strips an empty or relative PATH entry before spawning git, so a file literally named "git" in the target directory can\'t run instead', () => {
        // execFileSync resolves a bare command name against PATH — and,
        // since Node chdirs to `cwd` before resolving it, against the
        // TARGET directory a probe was invoked on, not this process's own
        // invocation directory. An empty PATH entry (POSIX treats a
        // leading, trailing, or doubled `:` as one, per execvp(3)) or a
        // relative one (`.`, `bin`) resolves against that target
        // directory. Every probe in this file accepts an externally-
        // influenced target — a Codex-attached thread's own directory is
        // a real one. Confirmed by direct repro before fixing: an
        // unmodified PATH with a leading empty entry let a file literally
        // named `git`, placed in the target directory, run instead of the
        // real executable, with a plain
        // `execFileSync('git', ..., { cwd, env: { PATH: '' } })` — no
        // symlink or PATH-ordering trick needed.
        const repoRoot = tempDir('hapi-worktreeEnv-pathstrip-repo-');
        initGitRepo(repoRoot);

        const plantedMarker = join(repoRoot, 'planted-git-ran');
        const plantedGitPath = join(repoRoot, 'git');
        writeFileSync(plantedGitPath, [
            '#!/bin/sh',
            `touch "${plantedMarker}"`,
            'exit 1'
        ].join('\n'));
        chmodSync(plantedGitPath, 0o755);

        // A leading empty entry means "current directory" first in the
        // search order — the planted executable would be found before
        // the real one if this empty entry survived into the subprocess
        // env unmodified.
        setEnv('PATH', `:${process.env.PATH}`);

        expect(discoverGitCommonDir(repoRoot)).toBe(realpathSync(join(repoRoot, '.git')));
        expect(existsSync(plantedMarker)).toBe(false);
    });

    it.skipIf(process.platform === 'win32')('fails the probe, rather than forwarding an empty PATH, when every entry is non-absolute', () => {
        // `PATH: ''` is NOT equivalent to omitting the key entirely: an
        // empty string is still a *present* PATH value, and Node/the OS
        // still treat it as containing exactly the one risk the test
        // above exists to catch (an empty entry resolves against `cwd`)
        // — so filtering every non-absolute entry out and then
        // forwarding the resulting empty string would silently reopen
        // the identical hole. Confirmed by direct repro before fixing:
        // a planted `git` in the target directory ran under
        // `env: { PATH: '' }` exactly as it did with an unfiltered PATH
        // consisting of one empty entry.
        //
        // Omitting the key itself (rather than emptying it) means
        // `resolveGitExecutable` has no absolute candidate to find —
        // there's no further fallback to an OS-level default search
        // path the way a bare `'git'` string passed straight to
        // `execFileSync` would have had, since resolution now happens
        // entirely in JS before any subprocess is spawned at all. The
        // probe fails and the key is omitted, same as any other
        // unresolved directory — a tighter, not a weaker, outcome than
        // the "stops resolving via the operator's own PATH" accepted
        // cost this mechanism already chose for this degenerate case.
        const repoRoot = tempDir('hapi-worktreeEnv-pathstrip-allrelative-repo-');
        initGitRepo(repoRoot);

        const plantedMarker = join(repoRoot, 'planted-git-ran');
        const plantedGitPath = join(repoRoot, 'git');
        writeFileSync(plantedGitPath, [
            '#!/bin/sh',
            `touch "${plantedMarker}"`,
            'exit 1'
        ].join('\n'));
        chmodSync(plantedGitPath, 0o755);

        // Every entry here is non-absolute — the filtered PATH has
        // nothing left at all, not just fewer entries than before.
        setEnv('PATH', '.');

        expect(discoverGitCommonDir(repoRoot)).toBeUndefined();
        expect(existsSync(plantedMarker)).toBe(false);
    });

    it.skipIf(process.platform === 'win32')('never consults the ambient, unfiltered PATH when the sanitized one has nothing absolute left', () => {
        // Cold review found a real gap in the test above: it only proves
        // the probe fails when the *resolved* PATH candidate string
        // happens not to exist relative to wherever this test process's
        // own `process.cwd()` is — an environmental coincidence, not a
        // structural guarantee. The actual bug: `minimalGitEnv()` OMITS
        // `PATH` (not `''`) when every entry is filtered out, and
        // `resolveExecutable`'s own `options.pathValue ?? process.env.PATH`
        // treats `undefined` as "not supplied," falling through to this
        // process's AMBIENT, unfiltered PATH — which, in exactly this
        // scenario, can itself be non-absolute-only, producing a
        // *relative* resolved "executable" instead of `null`.
        //
        // A single `.` PATH entry is the shape that matters: `node:path`'s
        // `join('.', 'git')` collapses to the bare string `'git'` (no
        // separator), so the broken fallback's "resolved" result degrades
        // back into a bare name instead of staying a path `execFileSync`
        // would treat literally. `chdir` into `repoRoot` itself — the
        // probe's own `dir` — so `resolveExecutable`'s own existence
        // check (relative to this process's real `process.cwd()` at
        // call time) and the probe's target directory are the same
        // place, making the planted file in `repoRoot` something that
        // specific check can actually find. Confirmed directly before
        // fixing, red/green, not merely reasoned through: the assertion
        // that fails without the fix is `toBeUndefined()`, not the
        // planted-marker check — the broken fallback's resolved value
        // (now a bare `'git'` again) still omits `PATH` from the actual
        // `execFileSync` env, so the subprocess falls through to the
        // OS's own default search and finds the REAL git rather than the
        // planted one — succeeding with a present key where the probe
        // should have failed closed. That's a different observable
        // symptom than "the planted script ran," but the same underlying
        // defect: `resolveGitExecutable` returning something other than
        // `null` when it should have failed, because the ambient PATH it
        // silently fell back to was exactly the broken one that produced
        // `undefined` in the first place.
        const repoRoot = tempDir('hapi-worktreeEnv-pathstrip-ambient-repo-');
        initGitRepo(repoRoot);

        const plantedMarker = join(repoRoot, 'planted-git-ran');
        const plantedGitPath = join(repoRoot, 'git');
        writeFileSync(plantedGitPath, [
            '#!/bin/sh',
            `touch "${plantedMarker}"`,
            'exit 1'
        ].join('\n'));
        chmodSync(plantedGitPath, 0o755);

        // Ambient PATH has exactly one entry, and it's relative — the
        // identical shape `minimalGitEnv()` filters down to "nothing
        // left," then omits the key entirely.
        setEnv('PATH', '.');

        const originalCwd = process.cwd();
        process.chdir(repoRoot);
        try {
            expect(discoverGitCommonDir(repoRoot)).toBeUndefined();
        } finally {
            process.chdir(originalCwd);
        }
        expect(existsSync(plantedMarker)).toBe(false);
    });

    it.skipIf(process.platform === 'win32')('omits, rather than falls back, when a .git entry is a symlink whose target is currently missing', () => {
        // existsSync follows symlinks, so a `.git` symlink pointing at a
        // temporarily unavailable target (a drive not mounted right now,
        // a momentary race) would read as "nothing here" — the same
        // shape as the ambiguous, possibly-transient failures this
        // mechanism omits for everywhere else. A different invocation,
        // once the target is reachable, would resolve the true
        // git-common-dir key — leaving two sessions of the identical
        // checkout with two disagreeing keys if this one instead fell
        // back to realpath(directory). lstatSync (which doesn't follow
        // the symlink) detects the entry regardless of whether its
        // target currently resolves; with nothing above this directory,
        // git's own probe simply fails here directly (no enclosing
        // repository to nonfatal-walk into), landing on "undefined"
        // (omit) without this mechanism needing to follow the symlink
        // itself first.
        const checkoutDir = tempDir('hapi-worktreeEnv-danglinggit-checkout-');
        symlinkSync(join(checkoutDir, 'nonexistent-gitdir-target'), join(checkoutDir, '.git'));

        expect(discoverGitCommonDir(checkoutDir)).toBeUndefined();
    });

    it.skipIf(process.platform === 'win32')('omits, rather than inheriting the enclosing repository\'s key, when a nested checkout\'s own .git symlink is dangling', () => {
        // The case the standalone test above can't exercise: a directory
        // nested inside another, real repository, whose own .git symlink
        // is currently dangling. Confirmed by direct repro against real
        // git before trusting it here: `git rev-parse --git-common-dir`
        // run from inside a nested checkout with a dangling .git symlink
        // does NOT fail — git's own setup code treats the failed stat as
        // nonfatal and keeps walking upward, succeeding with the
        // *enclosing* repository's common dir instead. This is now caught
        // by the SAME mechanism that catches the missing-HEAD case below
        // (withDiscoveryCeiling fencing git's own subprocess at the
        // directory the filesystem walk found), not by a dedicated
        // reachability pre-check — a dedicated `statSync`-following check
        // used to live here and was removed once direct repro confirmed
        // the ceiling closes this escape too (see hasGitEntryAtOrAbove's
        // doc comment). Without either, this directory would get a
        // present, wrong key (the outer repo's) instead of omitting —
        // exactly the "two disagreeing keys for one directory" shape this
        // whole mechanism exists to avoid, just reached via a dangling
        // symlink instead of a git-init transition.
        const outerRepo = tempDir('hapi-worktreeEnv-nesteddangle-outer-');
        initGitRepo(outerRepo);
        const nestedDir = join(outerRepo, 'nested');
        mkdirSync(nestedDir);
        symlinkSync(join(nestedDir, 'nonexistent-gitdir-target'), join(nestedDir, '.git'));

        expect(discoverGitCommonDir(nestedDir)).toBeUndefined();
    });

    it('omits, rather than inheriting the enclosing repository\'s key, when a nested checkout\'s own .git directory is missing HEAD', () => {
        // A different way a `.git` entry can exist and still be invalid in
        // a way git's own discovery doesn't treat as fatal: a real .git
        // *directory* (not a symlink — the dangling-symlink test above
        // can't exercise this) that's missing HEAD, e.g. after a partial
        // restore. Confirmed by direct repro against real git before
        // trusting it: deleting a nested checkout's own .git/HEAD and
        // running `git rev-parse --git-common-dir` from inside it does NOT
        // fail — it succeeds with the ENCLOSING repository's common dir.
        // The filesystem pre-scan alone can't catch this (the .git entry
        // genuinely exists as a directory), so this is specifically
        // exercising withDiscoveryCeiling fencing the git subprocess at
        // the directory the pre-scan found, not the symlink-specific check
        // above.
        const outerRepo = tempDir('hapi-worktreeEnv-nestedincomplete-outer-');
        initGitRepo(outerRepo);
        const nestedDir = join(outerRepo, 'nested');
        mkdirSync(nestedDir);
        git(nestedDir, ['init', '-q']);
        rmSync(join(nestedDir, '.git', 'HEAD'));

        expect(discoverGitCommonDir(nestedDir)).toBeUndefined();
    });

    it.skipIf(process.platform === 'win32')('omits, rather than trusting an unvalidated result, when a broken nested checkout sits under a colon-bearing parent', () => {
        // A colon is a valid POSIX filename character. If the outer
        // checkout's own directory name contains one, the ceiling this
        // mechanism would otherwise set (that directory's path) can't be
        // represented as a single GIT_CEILING_DIRECTORIES entry at all —
        // git splits the env var on the identical delimiter, so a plain
        // ceiling attempt silently stops constraining anything. Rather
        // than omit unconditionally (see the two tests below for why that
        // would be an overreaction), the fallback here validates the
        // unfenced result against what the nested checkout's own entry
        // would resolve to if valid — and since its .git directory is
        // missing HEAD, it doesn't match, so this correctly omits rather
        // than trusting the outer repo's identity that git fell through
        // to. Confirmed by direct repro before trusting it: with a
        // colon-bearing outer directory, git's unfenced walk from the
        // nested checkout resolves the outer repo's identity, which the
        // validation here correctly recognizes as not belonging to the
        // nested directory.
        const outerRepo = tempDir('hapi-worktreeEnv-coloncheckout-outer:name-');
        initGitRepo(outerRepo);
        const nestedDir = join(outerRepo, 'nested');
        mkdirSync(nestedDir);
        git(nestedDir, ['init', '-q']);
        rmSync(join(nestedDir, '.git', 'HEAD'));

        expect(discoverGitCommonDir(nestedDir)).toBeUndefined();
    });

    it.skipIf(process.platform === 'win32')('still resolves a healthy checkout under a colon-bearing parent, rather than omitting a present key for no reason', () => {
        // The overreaction the validation fallback exists to avoid: an
        // unconditional omission whenever the ceiling can't be
        // represented would lose a perfectly good key for every checkout
        // that happens to live under a colon-bearing directory, not just
        // the broken ones the ceiling exists to protect against. The
        // colon must be in the checkout's own *parent* — that's what
        // becomes the (unrepresentable) ceiling value — not the checkout
        // directory itself, which is where gitEntry.at lands and plays no
        // part in the delimiter check. The checkout's own .git is
        // entirely valid, so the unfenced probe's result matches what's
        // expected and is trusted directly.
        const colonParent = tempDir('hapi-worktreeEnv-coloncheckout-healthy-parent:name-');
        const repoRoot = join(colonParent, 'repo');
        mkdirSync(repoRoot);
        initGitRepo(repoRoot);

        expect(discoverGitCommonDir(repoRoot)).toBe(realpathSync(join(repoRoot, '.git')));
    });

    it.skipIf(process.platform === 'win32')('still resolves a linked worktree under a colon-bearing primary checkout, rather than omitting a present key for no reason', () => {
        // The `.git` entry here is a *file* (a worktree pointer), not a
        // directory candidate — this shape was never at risk from
        // the escape the ceiling guards against (an invalid worktree
        // pointer fails loudly on its own), so the fallback trusts its
        // unfenced result directly rather than attempting the
        // directory validation that wouldn't apply to it anyway.
        // gitEntry.at for a worktree session is the *worktree* directory
        // itself (where its own .git file lives), not the primary
        // checkout — so the colon has to sit in the worktree's own
        // parent for the ceiling computation to land on it.
        const repoRoot = tempDir('hapi-worktreeEnv-coloncheckout-primary-');
        initGitRepo(repoRoot);
        const colonWorktreeContainer = tempDir('hapi-worktreeEnv-coloncheckout-wtcontainer:name-');
        const worktreeDir = join(colonWorktreeContainer, 'feat');
        git(repoRoot, ['worktree', 'add', '-b', 'feat', worktreeDir]);

        expect(discoverGitCommonDir(worktreeDir)).toBe(realpathSync(join(repoRoot, '.git')));
    });

    it.skipIf(process.platform === 'win32')('still resolves a checkout whose own .git directory redirects to a separate common directory, under a colon-bearing parent', () => {
        // A `.git` *directory* (unlike the worktree-pointer *file* shape
        // covered above) can carry its own `commondir` file redirecting
        // the shared object store elsewhere — not only the
        // `.git/worktrees/<name>/commondir` shape a linked worktree uses
        // internally, but one sitting directly at a checkout's top-level
        // `.git`. When that happens, `--git-common-dir`'s CORRECT
        // answer is the redirected location, not `gitEntry.at/.git` —
        // confirmed by direct repro before trusting it. Comparing
        // `--git-common-dir`'s result directly against `gitEntry.at/.git`
        // (an earlier version of this fallback) would reject this exactly
        // as if git had escaped upward, losing a present, valid key for
        // no reason — the same overreaction the two healthy-checkout
        // tests above guard against, but for this entry kind
        // specifically. The validation fix uses a *separate* probe,
        // `--absolute-git-dir`, to confirm no escape happened, then
        // trusts `--git-common-dir`'s (possibly redirected) answer rather
        // than the validation target itself.
        const colonParent = tempDir('hapi-worktreeEnv-commondir-redirect-parent:name-');
        const sharedStore = join(colonParent, 'shared-store');
        mkdirSync(sharedStore);
        git(sharedStore, ['init', '-q', '--bare']);
        const checkoutRoot = join(colonParent, 'checkout');
        const dotGit = join(checkoutRoot, '.git');
        mkdirSync(dotGit, { recursive: true });
        writeFileSync(join(dotGit, 'HEAD'), 'ref: refs/heads/main\n');
        writeFileSync(join(dotGit, 'commondir'), `${sharedStore}\n`);

        expect(discoverGitCommonDir(checkoutRoot)).toBe(realpathSync(sharedStore));
    });

    it.skipIf(process.platform === 'win32')('treats a directory on a separate filesystem as not-a-repo rather than deferring to an unrelated ancestor repo across the mount boundary', () => {
        // git's own discovery stops walking at a filesystem (mount)
        // boundary unless GIT_DISCOVERY_ACROSS_FILESYSTEM is set — this
        // walk must stop at the identical boundary (detected the same
        // way git does: comparing stat().dev between a directory and its
        // parent), or it can find an unrelated repository's `.git` across
        // a mount point `dir` has no actual relationship to, misreading
        // "not applicable to dir, stably" as "ambiguous" and losing the
        // symlink-collapse benefit for no reason. Mocks the device IDs
        // rather than depending on a real separate mount (e.g. /dev/shm),
        // which isn't guaranteed to exist in every environment this runs
        // in.
        const outerRepo = tempDir('hapi-worktreeEnv-boundary-outer-');
        initGitRepo(outerRepo);
        const innerDir = join(outerRepo, 'inner-mount');
        mkdirSync(innerDir);

        const realStatSync = vi.mocked(mockableStatSync).getMockImplementation();
        if (!realStatSync) throw new Error('expected a default mock implementation for statSync');
        // Keyed on the resolved (realpath'd) paths, not the raw tempDir()
        // strings: discovery calls statSync on its own physical/resolved
        // directory, and on a symlinked temp root (e.g. macOS's
        // /var/folders -> /private/var/folders) that never matches the
        // unresolved key, so neither lookup hits the mock and the walk
        // silently falls through to the real filesystem instead of the
        // mocked boundary.
        const devByPath = new Map([
            [realpathSync(innerDir), 999],
            [realpathSync(outerRepo), 1]
        ]);
        vi.mocked(mockableStatSync).mockImplementation((path, ...rest) => {
            const real = realStatSync(path, ...rest);
            const fakeDev = devByPath.get(String(path));
            return fakeDev === undefined ? real : Object.assign(Object.create(Object.getPrototypeOf(real)), real, { dev: fakeDev });
        });

        try {
            expect(discoverGitCommonDir(innerDir)).toBeNull();
        } finally {
            vi.mocked(mockableStatSync).mockImplementation(realStatSync);
        }
    });
});

describe('readWorktreeEnv', () => {
    const root = mkdtempSync(join(tmpdir(), 'hapi-worktree-env-'));

    afterEach(() => {
        vi.unstubAllEnvs();
        rmSync(root, { recursive: true, force: true });
    });

    it('uses the inherited record only inside that worktree', () => {
        const base = join(root, 'repo');
        const worktree = join(root, 'repo-worktrees', 'feat');
        const subdirectory = join(worktree, 'packages', 'app');
        mkdirSync(base, { recursive: true });
        mkdirSync(subdirectory, { recursive: true });
        vi.stubEnv('HAPI_WORKTREE_BASE_PATH', base);
        vi.stubEnv('HAPI_WORKTREE_BRANCH', 'feat');
        vi.stubEnv('HAPI_WORKTREE_NAME', 'feat');
        vi.stubEnv('HAPI_WORKTREE_PATH', worktree);
        vi.stubEnv('HAPI_WORKTREE_CREATED_AT', '123');

        vi.stubEnv('HAPI_INVOKED_CWD', worktree);
        expect(readWorktreeEnv()?.worktreePath).toBe(worktree);
        vi.stubEnv('HAPI_INVOKED_CWD', subdirectory);
        expect(readWorktreeEnv()?.worktreePath).toBe(worktree);
        // A web terminal of the worktree session, after `cd` to the main checkout.
        vi.stubEnv('HAPI_INVOKED_CWD', base);
        expect(readWorktreeEnv()).toBeNull();
    });
});
