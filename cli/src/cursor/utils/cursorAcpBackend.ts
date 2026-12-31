import { basename, join } from 'node:path';
import { homedir } from 'node:os';
import { cursorSpawnModelId } from '@hapi/protocol';
import { AcpSdkBackend } from '@/agent/backends/acp';
import { getAgentLaunchCommand } from '@/agent/agentLaunchCommand';
import { windowsWorkspacePathQuote } from '@/modules/common/shellQuote';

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
    /**
     * Grant Cursor workspace trust for `cwd` via `--trust --workspace`.
     * Defaults to true. Set false when `cwd` is a synthetic fallback (e.g. the
     * runner's own `process.cwd()`, not a real session workspace) — `--trust`
     * is a standing grant Cursor persists to disk, so a background probe must
     * not silently trust a directory the caller never chose.
     */
    trustWorkspace?: boolean;
};

/** Build `agent … acp` argv (global flags before the `acp` subcommand). */
export function buildCursorAcpArgs(opts: CursorAcpBackendOptions): string[] {
    // Cursor CLI >= 2026.12 refuses ACP session/new AND session/load with
    // "Workspace Trust Required" unless the workspace is pre-trusted.
    // --workspace must match the `cwd` passed to newSession()/loadSession()
    // on this backend (the CLI checks those ACP params against --workspace,
    // not the spawned process's own cwd). See cursorLegacyRemoteLauncher's
    // buildAgentArgs() for the same --trust --workspace pattern on the -p path.
    //
    // AcpSdkBackend spawns this argv with `shell: true` on win32 (see
    // buildAcpStdioSpawnOptions), where Node joins [command, ...args] into one
    // string with NO per-argument quoting — a cwd containing a space (common:
    // "C:\Users\John Doe\...") would otherwise split into multiple argv
    // tokens and truncate --workspace's value. windowsWorkspacePathQuote is
    // the plain-filesystem-path variant of shellQuote.ts's windowsCommandQuote
    // — cwd is a real directory, where % and ! are ordinary characters, not
    // the arbitrary command text windowsCommandQuote is right to reject them
    // from.
    const args: string[] = [];
    if (opts.trustWorkspace !== false) {
        const workspaceArg = process.platform === 'win32' ? windowsWorkspacePathQuote(opts.cwd) : opts.cwd;
        args.push('--trust', '--workspace', workspaceArg);
    }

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

export function createCursorAcpBackend(opts: CursorAcpBackendOptions): AcpSdkBackend {
    return new AcpSdkBackend({
        command: getAgentLaunchCommand('cursor'),
        args: buildCursorAcpArgs(opts),
        env: filterEnv(process.env),
        flavor: 'cursor',
        textChunkMode: 'delta',
    });
}

export const CURSOR_ACP_REQUIRED_MESSAGE =
    'Cursor ACP mode is required for new Cursor remote sessions. Run `agent update` and verify `agent help acp`.';
