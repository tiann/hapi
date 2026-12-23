import { basename, extname, join } from 'node:path';
import { homedir } from 'node:os';
import { cursorSpawnModelId } from '@hapi/protocol';
import { AcpSdkBackend } from '@/agent/backends/acp';
import { getCursorPathOverride, getCursorResolveCwd, resolveCursorLaunchCommand } from '@/agent/agentLaunchCommand';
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
 * Windows batch launchers resolve unqualified helpers from the process cwd
 * before PATH. Start those children in the trusted resolve directory and keep
 * the session workspace on ACP session/new and session/load.
 */
export function cursorAcpSpawnCwd(
    command: string,
    workspace: string,
    platform: NodeJS.Platform = process.platform,
): string {
    const ext = extname(command).toLowerCase();
    if (platform === 'win32' && (ext === '.cmd' || ext === '.bat')) {
        return getCursorResolveCwd();
    }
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
    return new AcpSdkBackend({
        command,
        args: buildCursorAcpArgs(opts),
        env: {
            ...filterEnv(process.env),
            // Cursor reads CURSOR_CONFIG_DIR, not the HAPI alias. Export the
            // same absolute profile the catalog capture records.
            CURSOR_CONFIG_DIR: getCursorCatalogProfileDir(),
        },
        flavor: 'cursor',
        spawnCwd: cursorAcpSpawnCwd(command, opts.cwd),
    });
}

export const CURSOR_ACP_REQUIRED_MESSAGE =
    'Cursor ACP mode is required for new Cursor remote sessions. Run `agent update` and verify `agent help acp`.';
