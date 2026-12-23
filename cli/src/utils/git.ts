import { execFileSync } from 'node:child_process';

/**
 * Variables that tie Git to one repository (`git rev-parse --local-env-vars`) and
 * override both `cwd` and `-C`. Like Git's own `sanitize_repo_env()`, this leaves out
 * GIT_CONFIG_PARAMETERS and GIT_CONFIG_COUNT, which can carry user settings such as
 * `safe.directory`.
 */
const REPO_LOCAL_GIT_ENV = new Set([
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_COMMON_DIR',
    'GIT_CONFIG',
    'GIT_DIR',
    'GIT_GRAFT_FILE',
    'GIT_IMPLICIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_NO_REPLACE_OBJECTS',
    'GIT_OBJECT_DIRECTORY',
    'GIT_PREFIX',
    'GIT_REPLACE_REF_BASE',
    'GIT_SHALLOW_FILE',
    'GIT_WORK_TREE'
]);

/** The inherited environment, minus anything that would point Git at another repository. */
export function gitEnv(): NodeJS.ProcessEnv {
    // Windows ignores the case of variable names, but a copy of process.env does not
    return Object.fromEntries(
        Object.entries(process.env).filter(([key]) => !REPO_LOCAL_GIT_ENV.has(key.toUpperCase()))
    );
}

/** Trimmed stdout of a Git command in `cwd`, or null when it fails or prints nothing. */
export function runGit(args: string[], cwd: string, timeout?: number): string | null {
    try {
        const output = execFileSync('git', args, {
            cwd,
            encoding: 'utf8',
            stdio: ['ignore', 'pipe', 'ignore'],
            timeout,
            env: gitEnv()
        }).trim();
        return output.length > 0 ? output : null;
    } catch {
        return null;
    }
}
