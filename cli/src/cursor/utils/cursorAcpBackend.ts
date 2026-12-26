import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import { cursorSpawnModelId } from '@hapi/protocol';
import { AcpSdkBackend } from '@/agent/backends/acp';
import {
    absolutizeEnvPath,
    cursorSpawnEnv,
    filterEnv,
    getCursorPathOverride,
    getCursorResolveCwd,
    resolveCursorLaunchCommand,
} from '@/agent/agentLaunchCommand';
import { getCursorCatalogProfileDir } from '@/modules/common/cursorModelsSharedCache';

export type CursorAcpBackendOptions = {
    cwd: string;
    model?: string | null;
    /** When true, spawn with `--auto-review` (Cursor Smart Auto). */
    autoReview?: boolean;
    /**
     * Cursor-native worktree. `true` / `''` → `--worktree` (agent picks a name).
     * Non-empty string → `--worktree <name>`.
     */
    worktree?: boolean | string;
    /** Extra workspace roots (`--add-dir`, repeatable). */
    addDirs?: readonly string[];
};

/** Build `agent … acp` argv (global flags before the `acp` subcommand). */
export function buildCursorAcpArgs(opts: Omit<CursorAcpBackendOptions, 'cwd'>): string[] {
    const args: string[] = [];

    if (opts.autoReview) {
        args.push('--auto-review');
    }

    if (opts.worktree !== undefined && opts.worktree !== false) {
        args.push('--worktree');
        if (typeof opts.worktree === 'string') {
            const name = opts.worktree.trim();
            if (name) {
                args.push(name);
            }
        }
    }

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
    return join(homedir(), '.cursor', 'worktrees', basename(repoPath), name);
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
    const env = absolutizeEnvPath(filterEnv(process.env), trustedCwd);
    return new AcpSdkBackend({
        command,
        args: buildCursorAcpArgs(opts),
        env: cursorSpawnEnv(command, {
            ...env,
            // Cursor reads CURSOR_CONFIG_DIR, not the HAPI alias. Every call
            // site does captureCursorCatalogOriginIdentity({ cwd: opts.cwd })
            // (session.path) immediately before constructing this backend --
            // that resolves profile via getCursorCatalogProfileDir({ cwd })
            // directly, so the backend must match it exactly here, not this
            // process's own getInvokedCwd() (a DIFFERENT session's basis
            // when opts.cwd belongs to a remote session). Using
            // getInvokedCwd() would connect under one profile while the
            // launcher's own origin capture believes it is a different one.
            CURSOR_CONFIG_DIR: getCursorCatalogProfileDir({ cwd: opts.cwd }),
        }),
        flavor: 'cursor',
        spawnCwd: cursorAcpSpawnCwd(command, opts.cwd),
    });
}

export const CURSOR_ACP_REQUIRED_MESSAGE =
    'Cursor ACP mode is required for new Cursor remote sessions. Run `agent update` and verify `agent help acp`.';
