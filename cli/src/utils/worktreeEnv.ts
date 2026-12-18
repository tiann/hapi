import { execFileSync } from 'node:child_process';
import { lstatSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

import type { WorktreeInfo } from '@/runner/worktree';
import { logger } from '@/ui/logger';
import { getInvokedCwd } from '@/utils/invokedCwd';

export function readWorktreeEnv(): WorktreeInfo | null {
    return readWorktreeFromEnv() ?? readWorktreeFromGit();
}

/**
 * The repo identity for `dir` — git's own common directory, resolved
 * against `dir` itself rather than this process's own invoked cwd. For a
 * directory that didn't invoke this process — an attached Codex thread's
 * own cwd, for example — that's the only authoritative way to know what
 * repository it actually belongs to: borrowing the invoking process's own
 * context can describe an unrelated repo entirely.
 *
 * Deliberately does not ask "is `dir` a linked worktree" at all, and does
 * not try to locate a *working directory* to use as the basis — both of
 * those were an earlier, rejected shape. Confirmed by direct repro against
 * two real, previously-reported sessions of the same repo (one with no
 * worktree metadata, one a linked worktree): git's own `--git-common-dir`
 * returns byte-identical values whether queried from the primary checkout
 * or any linked worktree of it, which is exactly the stable, repo-scoped
 * identity this needs, with nothing to guess. Realpathing `dir` itself
 * instead for the primary case — the first, rejected version of this fix —
 * produces a *different* value one path segment short of the worktree
 * case's answer (missing the trailing `.git`), so it fixed every synthetic
 * fixture while leaving the originally-reported bug exactly as broken;
 * caught only by checking the real reported pair, not more fixtures.
 *
 * The returned value is a real, existing directory (git's own metadata
 * store), but it is not a project directory a human would recognize —
 * callers must never display it, only compare it.
 *
 * Runs with a minimal env (only what git itself needs — see
 * minimalGitEnv()) so an inherited GIT_DIR/GIT_WORK_TREE/etc. from this
 * process's own invocation can't redirect the probe at a different
 * repository than `dir`.
 *
 * Returns three distinct states, though the caller (resolveProjectCanonicalKey)
 * now omits the key on either kind of "no identity" result — see that
 * function's own doc comment for why a fallback for the `null` case was
 * tried and reverted. The states are kept distinct here anyway, because
 * they still mean different things internally (see runCanonicalKeyProbe's
 * logging below): `null` means `dir` is genuinely, permanently not part
 * of any git repository — no `.git` entry anywhere above it on disk —
 * which is the common, unremarkable, expected case for most working
 * directories and not worth logging. `undefined` means either a `.git`
 * entry WAS found but git itself then failed to resolve an identity from
 * it (dubious-ownership protection, a permission error, a worktree whose
 * administrative data is gone, git transiently missing), or the `.git`
 * lookup itself couldn't be completed (an unreadable parent directory) —
 * an anomaly worth logging either way, even though the caller treats it
 * identically to `null` now.
 *
 * The `null`/`undefined` split is answered by a plain filesystem walk
 * (hasGitEntryAtOrAbove, below), never by classifying git's stderr text.
 * An earlier version used stderr matching for exactly this split —
 * "genuinely not a repo" vs "ambiguous" — and three review rounds each
 * added one more message to it (git has many diagnostics, they vary by
 * version and locale), so it was deleted entirely. This filesystem check
 * answers the same split cheaply and without any message enumeration:
 * confirmed, before relying on it, that the only standard ways git
 * resolves an identity *without* a discoverable `.git` entry are
 * `GIT_DIR`/`GIT_WORK_TREE`, and minimalGitEnv() already never forwards
 * either — checked directly against both a linked worktree whose
 * administrative data was deleted (its `.git` *file* survives; git
 * itself still fails, correctly landing in the `undefined` branch) and a
 * `--separate-git-dir` checkout (its `.git` *file*, not directory, is
 * what the walk needs to find, and does).
 *
 * This is the third time a guard in this mechanism got deleted rather
 * than extended (the borrowed worktree source, the worktree-vs-not
 * branch) and the fifth time a simplification needed correcting rather
 * than just reverting: each round moved the line, not just patched
 * around where it last broke.
 *
 * Still logs an unclassified git-probe failure's raw message (see
 * runCanonicalKeyProbe below) without branching on it: the key is now
 * silently omitted on every "no identity" outcome, so the log line is
 * the only thing that makes a systematic failure — a git version change,
 * a permissions regression, a container quirk — discoverable at all.
 */
export function discoverGitCommonDir(dir: string): string | null | undefined {
    const resolvedDir = physicalDir(dir);
    if (resolvedDir === undefined) {
        logger.debug(`[CANONICAL-KEY] realpath failed for ${dir} before any git probe could run`);
        return undefined;
    }
    const gitEntryState = hasGitEntryAtOrAbove(resolvedDir);
    if (gitEntryState === 'not-found') return null;
    if (gitEntryState === 'indeterminate') {
        logger.debug(`[CANONICAL-KEY] could not determine whether a .git entry exists at or above ${dir}`);
        return undefined;
    }
    const env = minimalGitEnv();
    // resolvedDir, not dir: hasGitEntryAtOrAbove already scanned from
    // resolvedDir, and the relative-path re-anchoring below assumes git
    // computed its output relative to that same directory. Running the
    // subprocess against the original `dir` instead would let a symlink
    // retargeted between the scan above and this call (a narrow race)
    // probe a *different* checkout while still re-anchoring its result
    // against the one scanned moments earlier — silently persisting the
    // old checkout's identity as the key for whatever the symlink now
    // points to.
    const gitCommonDir = runCanonicalKeyProbe(['rev-parse', '--git-common-dir'], resolvedDir, env, 'git-common-dir');
    if (!gitCommonDir) return undefined;
    return normalizePath(gitCommonDir, resolvedDir);
}

// A `.git` entry (file or directory — a linked worktree, submodule, or
// `--separate-git-dir` checkout all leave a *file* here, not a directory)
// at or above `dir` is the one structural fact that distinguishes "dir is
// genuinely not part of any git repository" from "something about this
// repository failed to resolve". Walks from the realpath'd directory, not
// the possibly-symlinked original, for the same reason the relative
// git-common-dir output is re-anchored against it elsewhere in this file.
//
// Two things this walk must get right that a naive `existsSync` loop
// doesn't:
//
// 1. `existsSync` follows symlinks, so a `.git` that's a symlink to a
//    *currently* unavailable target (a drive not mounted right now, a
//    momentary race) reads as "nothing here" — genuinely-not-a-repo,
//    safe to fall back — when it's actually the same ambiguous,
//    possibly-transient shape as every other failure this mechanism
//    omits for: a *different* invocation, with the target reachable,
//    would get the true git-common-dir key, leaving two sessions of the
//    identical checkout with two disagreeing keys. Detected via
//    `lstatSync` instead, which reports the entry exists without
//    resolving through it; only a definitive ENOENT counts as "not
//    found", and any other lookup error is treated as indeterminate
//    (omit) rather than guessed at either way.
// 2. git's own discovery stops walking at a filesystem (mount) boundary
//    unless `GIT_DISCOVERY_ACROSS_FILESYSTEM` is set — this walk must
//    stop at the identical boundary, or it can find an unrelated
//    repository's `.git` across a mount point that `dir` has no actual
//    relationship to, misreading "not applicable to dir, stably" (safe
//    to fall back) as "ambiguous" (omit) for no reason — the one
//    direction this check exists to avoid losing symlink-collapse
//    behavior over. Boundaries are detected the same way git's own
//    discovery does: comparing `stat().dev` between a directory and its
//    parent.
function hasGitEntryAtOrAbove(resolvedDir: string): 'found' | 'not-found' | 'indeterminate' {
    let current = resolvedDir;
    let currentDev: number;
    try {
        currentDev = statSync(current).dev;
    } catch {
        return 'indeterminate';
    }
    while (true) {
        const gitEntry = lstatEntryExists(join(current, '.git'));
        if (gitEntry === 'indeterminate') return 'indeterminate';
        if (gitEntry) return 'found';
        const bareSignature = bareRepoSignatureAt(current);
        if (bareSignature === 'indeterminate') return 'indeterminate';
        if (bareSignature === 'found') return 'found';
        const parent = dirname(current);
        if (parent === current) return 'not-found';
        let parentDev: number;
        try {
            parentDev = statSync(parent).dev;
        } catch {
            return 'indeterminate';
        }
        if (parentDev !== currentDev) return 'not-found';
        current = parent;
        currentDev = parentDev;
    }
}

// A bare repository has no `.git` entry anywhere — the directory *is* the
// repository, with `HEAD`, `objects`, and `refs` directly inside it. Real
// git's own discovery recognizes being invoked directly inside one of
// these (that's how `cd some.git && git log` works on a bare clone
// without GIT_DIR ever being set), so a `.git`-entry-only check
// incorrectly treats a session whose directory is a bare repo the same
// as a plain, non-git folder — silently omitting a key for a directory
// that genuinely has a git identity. Checked at every level of the walk
// in `hasGitEntryAtOrAbove`, alongside the `.git`-entry check right next
// to it, for the same reason the rest of this walk mirrors git's own
// discovery rather than a narrower approximation of it.
function bareRepoSignatureAt(dir: string): 'found' | 'not-found' | 'indeterminate' {
    for (const name of ['HEAD', 'objects', 'refs']) {
        const result = lstatEntryExists(join(dir, name));
        if (result === 'indeterminate') return 'indeterminate';
        if (result === false) return 'not-found';
    }
    return 'found';
}

// `lstatSync` rather than `existsSync`: does not follow a symlink, so a
// `.git` symlink with a currently-missing target still reports as
// "exists" here — see hasGitEntryAtOrAbove's doc comment above.
function lstatEntryExists(path: string): boolean | 'indeterminate' {
    try {
        lstatSync(path);
        return true;
    } catch (error) {
        const code = typeof error === 'object' && error !== null && 'code' in error ? (error as { code?: unknown }).code : undefined;
        return code === 'ENOENT' ? false : 'indeterminate';
    }
}

// Captures stderr purely for the debug log below, never to branch on: see
// discoverGitCommonDir's doc comment for why classifying this text
// stopped being worth its unbounded, version/locale-dependent upkeep.
function runCanonicalKeyProbe(args: string[], dir: string, env: NodeJS.ProcessEnv, label: string): string | null {
    try {
        const output = execFileSync('git', args, {
            cwd: dir,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            env
        });
        const trimmed = output.replace(/\n$/, '');
        return trimmed.length > 0 ? trimmed : null;
    } catch (error) {
        const stderr = typeof error === 'object' && error !== null && 'stderr' in error
            ? String((error as { stderr?: unknown }).stderr ?? '').trim()
            : '';
        logger.debug(`[CANONICAL-KEY] ${label} probe failed for ${dir}: ${stderr || '(no stderr)'}`);
        return null;
    }
}

// Git computes any *relative* --git-common-dir output against its own
// getcwd(), which the kernel resolves through symlinks before git ever
// sees it — so a relative result must be re-anchored against `dir`'s own
// realpath, not the possibly-symlinked string the caller passed in.
// path.resolve() is purely textual and can't tell the difference:
// resolving "../.git" against a symlinked `dir` cancels out the symlink's
// own path segment instead of a segment of whatever it points at, landing
// on a sibling of the symlink — which may not even exist, or worse, may be
// a real, unrelated directory — instead of the real repo's .git.
function physicalDir(dir: string): string | undefined {
    try {
        return realpathSync(dir);
    } catch {
        return undefined;
    }
}

// An allowlist, not a denylist: enumerating which git-behavior-changing
// variables (GIT_DIR, GIT_WORK_TREE, GIT_CEILING_DIRECTORIES,
// GIT_DISCOVERY_ACROSS_FILESYSTEM, ...) to strip can never be proven
// complete, since git's env surface isn't closed and new variables can
// alter discovery in ways nobody enumerated for. Passing only what git
// itself needs to run is robust to every variable nobody thought of.
//
// XDG_CONFIG_HOME, GIT_CONFIG_GLOBAL, and GIT_CONFIG_SYSTEM are on this
// list for the opposite reason most of the others are: omitting any of
// them is itself a behavior change, not a safe default. git reads its
// global config from $XDG_CONFIG_HOME/git/config when that's set (falling
// back to ~/.config/git/config), from the path GIT_CONFIG_GLOBAL names
// instead of ~/.gitconfig when that's set, or from the path
// GIT_CONFIG_SYSTEM names instead of /etc/gitconfig when that's set — a
// user (or, for the system file, a shared machine's administrator) who
// trusts a shared repository via a `safe.directory` entry stored at any
// of those non-default locations would have that trust silently hidden
// from this probe, surfacing as a (now uniformly-handled, but still
// weaker) fallback for a directory that's already been explicitly
// trusted. Verified all three by direct repro: `git config --get
// safe.directory` finds an entry stored only at a custom location when
// the corresponding variable is set, and finds nothing when it's
// stripped. Unlike GIT_DIR/GIT_WORK_TREE, all three only affect *which
// config files* git reads for the directory it's already examining —
// never which repository it resolves to — so including them doesn't
// reopen the redirection risk the allowlist exists to close.
//
// This allowlist can never be proven complete for every config-location
// variable git might ever read trust settings from — same as the
// variables above it can't be proven complete for every
// discovery-redirecting variable. The difference is consequence, not
// risk: missing one of *those* could silently redirect discovery to the
// wrong repository; missing one of *these* only costs the weaker
// realpath(directory) fallback instead of the stronger git-identity key
// — real, but low-stakes, and not a reason to treat every future
// candidate as urgent.
const MINIMAL_GIT_ENV_KEYS = ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'windir', 'HOMEDRIVE', 'HOMEPATH', 'TEMP', 'TMP', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM'] as const;

export function minimalGitEnv(): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const key of MINIMAL_GIT_ENV_KEYS) {
        const value = process.env[key];
        if (value !== undefined) env[key] = value;
    }
    return env;
}

function readWorktreeFromEnv(): WorktreeInfo | null {
    const basePath = process.env.HAPI_WORKTREE_BASE_PATH?.trim();
    const branch = process.env.HAPI_WORKTREE_BRANCH?.trim();
    const name = process.env.HAPI_WORKTREE_NAME?.trim();
    const worktreePath = process.env.HAPI_WORKTREE_PATH?.trim();
    const createdAtRaw = process.env.HAPI_WORKTREE_CREATED_AT?.trim();

    if (!basePath || !branch || !name || !worktreePath || !createdAtRaw) {
        return null;
    }

    const createdAt = Number(createdAtRaw);
    if (!Number.isFinite(createdAt)) {
        return null;
    }

    return {
        basePath,
        branch,
        name,
        worktreePath,
        createdAt
    };
}

function readWorktreeFromGit(): WorktreeInfo | null {
    const cwd = getInvokedCwd();
    const env = process.env;
    const start = Date.now();
    let result: WorktreeInfo | null = null;

    try {
        const isInside = runGit(['rev-parse', '--is-inside-work-tree'], cwd, env);
        if (isInside !== 'true') {
            return null;
        }

        const gitDir = runGit(['rev-parse', '--git-dir'], cwd, env);
        const gitCommonDir = runGit(['rev-parse', '--git-common-dir'], cwd, env);
        if (!gitDir || !gitCommonDir) {
            return null;
        }

        const resolvedGitDir = normalizePath(gitDir, cwd);
        const resolvedGitCommonDir = normalizePath(gitCommonDir, cwd);
        if (resolvedGitDir === resolvedGitCommonDir) {
            return null;
        }

        const worktreeRoot = runGit(['rev-parse', '--show-toplevel'], cwd, env);
        if (!worktreeRoot) {
            return null;
        }
        const worktreePath = normalizePath(worktreeRoot, cwd);
        const basePath = dirname(resolvedGitCommonDir);

        const branch = runGit(['symbolic-ref', '--short', 'HEAD'], cwd, env)
            ?? runGit(['rev-parse', '--short', 'HEAD'], cwd, env);
        if (!branch) {
            return null;
        }

        result = {
            basePath,
            branch,
            name: basename(worktreePath),
            worktreePath,
            createdAt: readCreatedAt(worktreePath)
        };
        return result;
    } finally {
        const elapsedMs = Date.now() - start;
        logger.debug(`[WORKTREE] Git probe ${result ? 'hit' : 'miss'} in ${elapsedMs}ms`);
    }
}

function runGit(args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): string | null {
    try {
        const output = execFileSync('git', args, {
            cwd,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            env
        });
        // Strip only the trailing record terminator, not every leading and
        // trailing whitespace character: these are path-valued outputs on
        // POSIX, where a trailing space in a directory name is legal. A
        // blanket `.trim()` would silently corrupt that path into a
        // different, truncated one that can itself be a real, existing,
        // unrelated directory — the same risk as the other sites in this
        // field's lifetime, just at the string-handling layer instead of a
        // logic one.
        //
        // Strips a bare `\n` only, never an optional leading `\r` too: git's
        // plumbing commands (rev-parse included) always terminate with a
        // bare LF on every platform, by long-standing design, specifically
        // so scripts can parse the output predictably — never CRLF. So any
        // `\r` immediately before that final `\n` can only be a real,
        // legal-on-POSIX trailing carriage return that's part of the path
        // itself, never git's own line ending. Consuming it as if it were
        // would truncate the path the same way a blanket `.trim()` would.
        const trimmed = output.replace(/\n$/, '');
        return trimmed.length > 0 ? trimmed : null;
    } catch {
        return null;
    }
}

function normalizePath(rawPath: string, cwd: string): string {
    const resolved = isAbsolute(rawPath) ? rawPath : resolve(cwd, rawPath);
    try {
        return realpathSync(resolved);
    } catch {
        return resolved;
    }
}

function readCreatedAt(worktreePath: string): number {
    try {
        const stat = statSync(worktreePath);
        const birthtimeMs = Math.round(stat.birthtimeMs);
        if (Number.isFinite(birthtimeMs) && birthtimeMs > 0) {
            return birthtimeMs;
        }
        const ctimeMs = Math.round(stat.ctimeMs);
        if (Number.isFinite(ctimeMs) && ctimeMs > 0) {
            return ctimeMs;
        }
    } catch {
        return Date.now();
    }
    return Date.now();
}
