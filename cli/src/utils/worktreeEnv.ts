import { execFileSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, resolve } from 'node:path';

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
 * Returns three distinct states a caller must not collapse into each
 * other: `null` means `dir` is definitively not inside any git work tree
 * (confirmed by git's own "not a git repository" message, not just a
 * nonzero exit — see checkIsInsideWorkTree), which is the one case safe
 * to fall back to `dir` itself; `undefined` means either that the first
 * probe failed for some other, ambiguous reason (dubious-ownership
 * protection, a permission error, git transiently missing) or that `dir`
 * IS inside a work tree but a later probe failed — neither may fall back
 * to `dir`, since `dir` alone is exactly the wrong, present-but-mismatched
 * value this mechanism exists to avoid producing for a linked worktree.
 */
export function discoverGitCommonDir(dir: string): string | null | undefined {
    const env = minimalGitEnv();
    const isInside = checkIsInsideWorkTree(dir, env);
    if (isInside === 'not-a-repo') return null;
    if (isInside === 'unknown') return undefined;
    const gitCommonDir = runGit(['rev-parse', '--git-common-dir'], dir, env);
    if (!gitCommonDir) return undefined;
    const resolvedDir = physicalDir(dir);
    // `dir` existed moments ago — both git calls above ran with it as their
    // cwd — so this only fails in the narrow window where it was removed
    // in between. Omit rather than fall back to the unresolved `dir`: that
    // fallback is exactly the textual-resolution bug this function exists
    // to avoid whenever gitCommonDir's output is relative.
    if (resolvedDir === undefined) return undefined;
    return normalizePath(gitCommonDir, resolvedDir);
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
// XDG_CONFIG_HOME is on this list for the opposite reason most of the
// others are: omitting it is itself a behavior change, not a safe
// default. git reads its global config from $XDG_CONFIG_HOME/git/config
// when that variable is set (falling back to ~/.config/git/config
// otherwise) — a user who trusts a shared repository via a
// `safe.directory` entry stored at a non-default XDG location would have
// that trust silently hidden from this probe without it, surfacing as a
// dubious-ownership failure for a directory the user has already
// explicitly trusted. Verified by direct repro: `git config --get
// safe.directory` finds an entry stored only at a custom
// $XDG_CONFIG_HOME/git/config when that variable is set, and finds
// nothing when it's stripped. Unlike GIT_DIR/GIT_WORK_TREE, it only
// affects *which config files* git reads for the directory it's already
// examining — never which repository it resolves to — so including it
// doesn't reopen the redirection risk the allowlist exists to close.
const MINIMAL_GIT_ENV_KEYS = ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'windir', 'HOMEDRIVE', 'HOMEPATH', 'TEMP', 'TMP', 'XDG_CONFIG_HOME'] as const;

function minimalGitEnv(): NodeJS.ProcessEnv {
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

// `--is-inside-work-tree` failing is ambiguous by exit code alone: a
// directory that's genuinely not a git repo at all, and a directory that
// IS a real work tree but hit some other failure (dubious-ownership
// protection, a permission error on .git, git transiently missing from
// PATH, or a worktree whose administrative `.git/worktrees/<name>` data
// is itself gone — unavailable, not merely stale), both throw with a
// nonzero exit and no stdout. Collapsing both to "not a repo" would be
// safe for the former (the overwhelmingly common case — falling back to
// realpath(directory) is the *correct* basis for an ordinary non-git
// directory) but wrong for the latter (the caller would write a
// present-but-unverified key for what might be a linked worktree).
// Distinguished by matching git's own `stderr` text instead of just the
// exit code — specifically git's ordinary repository-discovery
// diagnostics, not merely "not a git repository": a worktree whose
// administrative gitdir is unavailable fails with a *different* message
// that also happens to contain that shorter substring — "fatal: not a
// git repository: <path>", no "(or any of the parent directories)" — so
// matching only the short phrase misclassified that case as "genuinely
// no repo here" too. minimalGitEnv() already excludes LANG/LC_ALL, so an
// NLS-enabled git falls back to the C locale here regardless of the
// host's locale settings — this stays English.
//
// Two distinct phrasings both mean "genuinely no repo here" and must
// both match: the ordinary walk-to-root diagnostic, "not a git
// repository (or any of the parent directories)", and the one git emits
// when discovery hits a filesystem mount boundary before reaching root
// (tmpfs mounts like /dev/shm, a separate disk, a container volume) —
// "not a git repository (or any parent up to mount point ...) Stopping
// at filesystem boundary" — different wording for the same "no repo"
// outcome, by design: git refuses to walk across mount boundaries unless
// GIT_DISCOVERY_ACROSS_FILESYSTEM is set. Verified both by direct repro
// (a plain directory on the same filesystem vs. one under /dev/shm)
// before adding the second match.
function checkIsInsideWorkTree(dir: string, env: NodeJS.ProcessEnv): 'inside' | 'not-a-repo' | 'unknown' {
    try {
        const output = execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
            cwd: dir,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'pipe'],
            env
        });
        return output.trim() === 'true' ? 'inside' : 'not-a-repo';
    } catch (error) {
        const stderr = typeof error === 'object' && error !== null && 'stderr' in error
            ? String((error as { stderr?: unknown }).stderr ?? '')
            : '';
        const isGenuinelyNotARepo = stderr.includes('not a git repository (or any of the parent directories)')
            || stderr.includes('Stopping at filesystem boundary');
        return isGenuinelyNotARepo ? 'not-a-repo' : 'unknown';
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
