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
 * Discovers the git worktree relationship by probing `dir` itself, not this
 * process's own invoked cwd. For a directory that didn't invoke this
 * process — an attached Codex thread's own cwd, for example — that's the
 * only authoritative way to know what repository it actually belongs to:
 * borrowing the invoking process's own worktree info can describe an
 * unrelated checkout entirely, and a directory merely nested inside another
 * worktree's path is not the same thing as being part of that worktree —
 * git resolves to the nearest enclosing repository either way, which this
 * reuses rather than approximating with a path-prefix check.
 *
 * Runs with a minimal env (only what git itself needs — see
 * minimalGitEnv()) so an inherited GIT_DIR/GIT_WORK_TREE/etc. from this
 * process's own invocation can't redirect the probe at a different
 * repository than `dir`, and overrides the probed basePath with
 * resolvePrimaryWorktreePath()'s answer, since dirname(gitCommonDir) is
 * wrong whenever the git directory doesn't live inside the checkout
 * (`git init --separate-git-dir=...`). That relocation is also where git's
 * own worktree registry runs out of information: it tracks a linked
 * worktree's real location, but the *main* worktree's own location is
 * normally inferred from where its git directory lives, which is exactly
 * what `--separate-git-dir` severs — there is no git-recorded answer left
 * to resolve in that case, only the relocated git directory itself, which
 * resolvePrimaryWorktreePath() refuses to mistake for a working directory.
 *
 * Returns three distinct things, not two, because they call for different
 * caller behavior: `null` means `dir` is not a linked worktree at all (the
 * caller should fall back to realpathing `dir` itself — an ordinary,
 * standalone directory); `'indeterminate'` means `dir` *is* confirmed to be
 * a linked worktree, but its primary checkout's location could not be
 * established. Those are not the same case — falling back to `dir` itself
 * for the second one would realpath the linked checkout's own directory,
 * which is a real, resolvable path that silently fails to group with the
 * primary checkout it's actually part of. The only safe answer there is no
 * key at all.
 */
export function discoverWorktreeFromDirectory(dir: string): WorktreeInfo | null | 'indeterminate' {
    const env = minimalGitEnv();
    const info = readWorktreeFromGit(dir, env);
    if (!info) return null;
    const primaryWorktreePath = resolvePrimaryWorktreePath(dir, env);
    if (!primaryWorktreePath) return 'indeterminate';
    return { ...info, basePath: primaryWorktreePath };
}

// An allowlist, not a denylist: enumerating which git-behavior-changing
// variables (GIT_DIR, GIT_WORK_TREE, GIT_CEILING_DIRECTORIES,
// GIT_DISCOVERY_ACROSS_FILESYSTEM, ...) to strip can never be proven
// complete, since git's env surface isn't closed and new variables can
// alter discovery in ways nobody enumerated for. Passing only what git
// itself needs to run is robust to every variable nobody thought of.
const MINIMAL_GIT_ENV_KEYS = ['PATH', 'HOME', 'USERPROFILE', 'SystemRoot', 'windir', 'HOMEDRIVE', 'HOMEPATH', 'TEMP', 'TMP'] as const;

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

function readWorktreeFromGit(cwd: string = getInvokedCwd(), env: NodeJS.ProcessEnv = process.env): WorktreeInfo | null {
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

/**
 * The primary checkout's own path, from git's own worktree registry —
 * authoritative where dirname(gitCommonDir) is not. A repository whose git
 * directory lives outside the checkout (`git init
 * --separate-git-dir=/elsewhere/repo.git`) has a common-dir parent that is
 * just storage, unrelated to where the checkout's files live — and two
 * unrelated repos that happen to store their git directories under the
 * same parent would collide on that parent as a "shared" basePath, a false
 * merge rather than a missed one. `git worktree list` always lists the main
 * worktree first, regardless of where its git directory physically sits.
 */
function resolvePrimaryWorktreePath(cwd: string, env: NodeJS.ProcessEnv): string | null {
    // -z terminates each attribute with NUL instead of LF (confirmed: a
    // worktree entry under -z is `worktree <path>\0HEAD ...\0branch ...\0\0`).
    // A POSIX path may legally contain a raw newline, which plain
    // `--porcelain` has no way to escape; splitting its output on '\n' would
    // truncate such a path at the embedded newline, and the truncated
    // prefix can itself be a real, existing, unrelated directory — a
    // silently wrong match, not a parse failure.
    const output = runGit(['worktree', 'list', '--porcelain', '-z'], cwd, env);
    if (!output) return null;
    const firstField = output.split('\0')[0] ?? '';
    // `s` (dotAll): the path this is extracting may itself contain a raw
    // newline (the whole reason for parsing -z output instead of plain
    // porcelain), and `.` does not match '\n' by default.
    const match = /^worktree (.+)$/s.exec(firstField);
    if (!match) return null;
    const primaryWorktreePath = normalizePath(match[1], cwd);

    // `git worktree list`'s own administrative files track a linked
    // worktree's real location, but not the main worktree's — when the main
    // checkout was created with `--separate-git-dir`, git has nothing to
    // report for it except the relocated git directory itself, which it
    // reports as the "worktree" path. That's not a working directory at
    // all, so trusting it would produce exactly the false-merge risk this
    // function exists to avoid (two unrelated repos whose git directories
    // happen to share a parent would otherwise collide on it). Detect this
    // by checking whether the reported path actually agrees with git's own
    // notion of the common git directory it names.
    const gitCommonDir = runGit(['rev-parse', '--git-common-dir'], cwd, env);
    if (!gitCommonDir) return null;
    const resolvedGitCommonDir = normalizePath(gitCommonDir, cwd);
    if (primaryWorktreePath === resolvedGitCommonDir) return null;

    return primaryWorktreePath;
}

function runGit(args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): string | null {
    try {
        const output = execFileSync('git', args, {
            cwd,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            env
        }).trim();
        return output.length > 0 ? output : null;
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
