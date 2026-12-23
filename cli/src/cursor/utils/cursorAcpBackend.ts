import { basename, extname, join } from 'node:path';
import { homedir } from 'node:os';
import { realpathSync } from 'node:fs';
import { cursorSpawnModelId } from '@hapi/protocol';
import { SAFE_WORKTREE_NAME } from '@hapi/protocol/apiTypes';
import type { WorktreeMetadata } from '@hapi/protocol/types';
import { AcpSdkBackend } from '@/agent/backends/acp';
import {
    absolutizePathEntries,
    getCursorPathOverride,
    getCursorResolveCwd,
    resolveCursorLaunchCommand,
} from '@/agent/agentLaunchCommand';
import { getCursorCatalogProfileDir } from '@/modules/common/cursorModelsSharedCache';

function filterEnv(env: NodeJS.ProcessEnv): Record<string, string> {
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(env)) {
        if (value !== undefined) {
            result[key] = value;
        }
    }
    return result;
}

export type CursorAcpBackendOptions = {
    cwd: string;
    model?: string | null;
    /** When true, spawn with `--auto-review` (Cursor Smart Auto). */
    autoReview?: boolean;
    /**
     * Cursor-native worktree. `true` / `''` → `--worktree` (agent picks a name).
     * A safe name → `--worktree <name>`; an unsafe one is dropped, as if no name was given.
     */
    worktree?: boolean | string;
    /** Extra workspace roots (`--add-dir`, repeatable). */
    addDirs?: readonly string[];
};

export const isSafeCursorWorktreeName = (name: string): boolean => SAFE_WORKTREE_NAME.test(name);

/** `--worktree [name]` argv, shared by the ACP and local launchers. An unsafe name is never handed to Cursor; it picks its own. */
export function cursorWorktreeArgs(worktree: boolean | string | undefined): string[] {
    if (worktree === undefined || worktree === false) return [];
    const name = typeof worktree === 'string' ? worktree.trim() : '';
    return SAFE_WORKTREE_NAME.test(name) ? ['--worktree', name] : ['--worktree'];
}

/** Build `agent … acp` argv (global flags before the `acp` subcommand). */
export function buildCursorAcpArgs(opts: Omit<CursorAcpBackendOptions, 'cwd'>): string[] {
    const args: string[] = [];

    if (opts.autoReview) {
        args.push('--auto-review');
    }

    args.push(...cursorWorktreeArgs(opts.worktree));

    for (const dir of opts.addDirs ?? []) {
        const trimmed = dir.trim();
        if (trimmed) {
            args.push('--add-dir', trimmed);
        }
    }

    const spawnModel = cursorSpawnModelId(opts.model);
    if (spawnModel) {
        args.push('--model', spawnModel);
    }

    args.push('acp');
    return args;
}

/**
 * Resolve the on-disk path Cursor uses for a named `--worktree`.
 * Matches CLI output: `~/.cursor/worktrees/<reponame>/<name>`.
 */
export function resolveCursorNativeWorktreePath(repoPath: string, worktreeName: string): string {
    const name = worktreeName.trim();
    if (!name) {
        throw new Error('Cursor worktree name is required to resolve path');
    }
    // Cursor uses its real cwd, so a symlinked checkout maps to the target's name.
    let repo = repoPath;
    try { repo = realpathSync(repoPath); } catch {}
    return join(homedir(), '.cursor', 'worktrees', basename(repo), name);
}

/** Worktree metadata for a named Cursor-native worktree (null when none). */
export function cursorNativeWorktreeMetadata(repoPath: string, worktree: boolean | string | undefined): WorktreeMetadata | null {
    const name = typeof worktree === 'string' ? worktree.trim() : '';
    // Only a name buildCursorAcpArgs passes to Cursor creates this path.
    if (!SAFE_WORKTREE_NAME.test(name)) return null;
    return { basePath: repoPath, branch: name, name, worktreePath: resolveCursorNativeWorktreePath(repoPath, name), cursorNative: true, createdAt: Date.now() };
}

/**
 * Native Cursor `--worktree` reads the process cwd as the repository.
 * Keep the session workspace as spawn cwd on every platform; helper lookup
 * is closed separately (PATH rewrite on Unix, cwd search disable on Windows).
 */
export function cursorAcpSpawnCwd(
    _command: string,
    workspace: string,
    _platform: NodeJS.Platform = process.platform,
): string {
    return workspace;
}

export function cursorAcpSpawnEnv(
    command: string,
    env: Record<string, string>,
    platform: NodeJS.Platform = process.platform,
): Record<string, string> {
    const ext = extname(command).toLowerCase();
    if (platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
        return {
            ...env,
            NoDefaultCurrentDirectoryInExePath: '1',
        };
    }
    return env;
}

export function createCursorAcpBackend(opts: CursorAcpBackendOptions): AcpSdkBackend {
    // Resolve before the child cwd becomes the workspace. A missing binary
    // must fail here: a sentinel path can still be spawned if that file exists.
    const command = resolveCursorLaunchCommand();
    if (!command) {
        const override = getCursorPathOverride();
        throw new Error(override.kind === 'relative'
            ? 'HAPI_CURSOR_PATH must be an absolute path'
            : 'Cursor Agent CLI could not be resolved');
    }
    const trustedCwd = getCursorResolveCwd();
    const env = filterEnv(process.env);
    if (typeof env.PATH === 'string') {
        env.PATH = absolutizePathEntries(env.PATH, trustedCwd);
    }
    return new AcpSdkBackend({
        command,
        args: buildCursorAcpArgs(opts),
        env: cursorAcpSpawnEnv(command, {
            ...env,
            // Cursor reads CURSOR_CONFIG_DIR, not the HAPI alias. Export the
            // same absolute profile the catalog capture records.
            CURSOR_CONFIG_DIR: getCursorCatalogProfileDir(),
        }),
        flavor: 'cursor',
        textChunkMode: 'delta',
        spawnCwd: cursorAcpSpawnCwd(command, opts.cwd),
    });
}

export const CURSOR_ACP_REQUIRED_MESSAGE =
    'Cursor ACP mode is required for new Cursor remote sessions. Run `agent update` and verify `agent help acp`.';
