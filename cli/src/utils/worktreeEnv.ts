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
 * Returns `null` on any failure to determine `dir`'s git identity, for
 * any reason — not a repo at all, dubious-ownership protection, a
 * permission error, a worktree whose administrative data is gone, git
 * transiently missing, the TOCTOU race in physicalDir() below, anything.
 * The caller (resolveProjectCanonicalKey) always falls back to
 * `realpath(dir)` on `null`, uniformly.
 *
 * This used to classify *why* the probe failed — distinguishing
 * "genuinely not a repo" (safe to fall back) from "ambiguous" (should
 * omit instead) by matching git's own stderr text, on the theory that
 * falling back for an ambiguous case could produce a present-but-wrong
 * key for a linked worktree. Traced through concretely rather than left
 * as a plausible-sounding risk: it doesn't happen. The fallback value is
 * never derived from git identity (it's always just realpath(dir)), so
 * it is never a worktree-matching value and never collides with an
 * unrelated directory (realpath is injective per real location) — it is
 * exactly as uninformative, and exactly as harmless, as omitting. Worse,
 * the scenario this was meant to protect against — a present key
 * suppressing a *working* fallback — can't occur, because `metadata
 * .worktree`'s own old-heuristic value is computed by a separate call to
 * the *same* is-inside-work-tree probe (readWorktreeFromGit, below), so
 * it fails in lockstep with this one: there is no working fallback left
 * to suppress. Deleting the classification instead *improves* one case:
 * a symlinked and a real spelling of the identical directory, both
 * hitting the same failure, now both realpath to the same value and
 * group — where distinguishing "ambiguous" from "not-a-repo" would have
 * omitted both. Every message-text match this classification needed
 * (three of them, by the third round) was also an unbounded, locale- and
 * git-version-dependent enumeration with no way to prove completeness —
 * the same problem a denylist has, just on stderr text instead of env
 * vars. This is the third time a guard in this mechanism got deleted
 * rather than extended (the borrowed worktree source, the
 * worktree-vs-not branch, now this): each time, the right fix was
 * removing the thing needing guarding, not adding another guard.
 *
 * Still logs an unclassified probe failure's raw message (see
 * runCanonicalKeyProbe below) without branching on it: a systematic
 * failure — a git version change, a permissions regression, a container
 * quirk — should stay discoverable even though no behavior depends on
 * its content. Omit-on-failure already converts a real bug into a silent
 * omission; losing the log line too would make it unfindable as well.
 */
export function discoverGitCommonDir(dir: string): string | null {
    const env = minimalGitEnv();
    const isInside = runCanonicalKeyProbe(['rev-parse', '--is-inside-work-tree'], dir, env, 'is-inside-work-tree');
    if (isInside !== 'true') return null;
    const gitCommonDir = runCanonicalKeyProbe(['rev-parse', '--git-common-dir'], dir, env, 'git-common-dir');
    if (!gitCommonDir) return null;
    const resolvedDir = physicalDir(dir);
    if (resolvedDir === undefined) {
        logger.debug(`[CANONICAL-KEY] realpath failed for ${dir} immediately after a successful git probe (race)`);
        return null;
    }
    return normalizePath(gitCommonDir, resolvedDir);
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
// XDG_CONFIG_HOME and GIT_CONFIG_GLOBAL are on this list for the opposite
// reason most of the others are: omitting either is itself a behavior
// change, not a safe default. git reads its global config from
// $XDG_CONFIG_HOME/git/config when that's set (falling back to
// ~/.config/git/config), or from the path GIT_CONFIG_GLOBAL names
// instead of ~/.gitconfig when that's set — a user who trusts a shared
// repository via a `safe.directory` entry stored at either non-default
// location would have that trust silently hidden from this probe,
// surfacing as a (now uniformly-handled, but still weaker) fallback for
// a directory the user has already explicitly trusted. Verified both by
// direct repro: `git config --get safe.directory` finds an entry stored
// only at a custom location when the corresponding variable is set, and
// finds nothing when it's stripped. Unlike GIT_DIR/GIT_WORK_TREE, both
// only affect *which config files* git reads for the directory it's
// already examining — never which repository it resolves to — so
// including them doesn't reopen the redirection risk the allowlist
// exists to close.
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
const MINIMAL_GIT_ENV_KEYS = ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'windir', 'HOMEDRIVE', 'HOMEPATH', 'TEMP', 'TMP', 'XDG_CONFIG_HOME', 'GIT_CONFIG_GLOBAL'] as const;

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
